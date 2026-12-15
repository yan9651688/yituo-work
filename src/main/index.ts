/**
 * 易拓·Work Electron 主进程入口
 *
 * 严格遵循：
 * - YITUO_APP_AUTH_AGENT.md（RFC 8628 设备流、固定域校验、safeStorage 存盘、零密钥外泄）
 * - E1–E5 已决架构（原生三端点直连 + 工作记忆卡 + 纯客户端压缩 + utilityProcess 隔离 + 单次成本预估）
 * - macOS 原生隐藏标题栏窗口融合与最小权限沙箱隔离
 */

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  protocol,
  safeStorage,
  shell,
  type IpcMainInvokeEvent,
} from 'electron'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { routingPreferences } from '../shared/model-selection'
import type { RecoveredIndex } from './session-index'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import {
  computeModelPoolTopology,
  matchesConnection,
  createFallbackPricingCatalog,
  discoverModelsForToken,
  estimateInvokedSkillsTokens,
  fetchYituoPricingCatalog,
  selectCheapHelperModel,
  toSkillInvocationRef,
  YITUO_PROD_ORIGIN,
  YituoDeviceAuthClient,
  type ActiveModelBinding,
  type DeviceAuthState,
  type GlobalMemoryItem,
  type ModelDescriptor,
  type ModelPoolTopology,
  type PricingCatalog,
  type RoutingMode,
  type RoutingPool,
  type SkillInvocationRef,
  type TokenPoolEntry,
  type ToolApprovalDecision,
  type TurnCostEstimate,
  type WorkingMemory,
  type YituoAuthUser,
} from '@yituo-work/core'
import type {
  AddManualTokenInput,
  AppSettings,
  BootstrapPayload,
  ConnectionActivity,
  CompactThreadResult,
  EstimateCostInput,
  LoginByokInput,
  ProjectInfo,
  PublicTokenInfo,
  SendPromptInput,
  SwitchModelInput,
  ThreadSnapshot,
  ThreadSummary,
} from '../shared/types'
import {
  ATTACHMENT_PROTOCOL_SCHEME,
  AttachmentService,
  getAttachmentContentType,
  type IngestBufferInput,
} from './attachments'
import { CONNECTION_READ_ERROR, KeyStore, maskApiKey, type SecretCipher } from './keystore'
import { getSpriteContentType, PET_PROTOCOL_SCHEME, PetCatalogService } from './pets'
import { SkillCatalogService } from './skills'
import { AppStateStore, trashArchivedThread } from './state'
import { AgentWorkerHost } from './worker-host'

const execFileAsync = promisify(execFile)
const MAX_AVATAR_BYTES = 5 * 1024 * 1024

protocol.registerSchemesAsPrivileged([
  {
    scheme: PET_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: ATTACHMENT_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
])

const APP_ID = process.env.YITUO_WORK_APP_ID?.trim() || 'yituo-work'
const APP_NAME = process.env.YITUO_WORK_APP_NAME?.trim() || '易拓·Work'
const INVITE_URL = process.env.YITUO_WORK_INVITE_URL?.trim() || ''

const isDevSandbox = !app.isPackaged && process.env.YITUO_WORK_DEV === '1'
const testHome = isDevSandbox && process.env.YITUO_WORK_TEST_HOME
  ? resolve(process.env.YITUO_WORK_TEST_HOME)
  : ''

if (testHome) {
  app.setPath('userData', join(testHome, '.yituo-work-data'))
}

function resolveOrigin(): string {
  if (isDevSandbox && process.env.YITUO_WORK_ORIGIN) {
    const u = new URL(process.env.YITUO_WORK_ORIGIN)
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
      return u.origin
    }
  }
  return YITUO_PROD_ORIGIN
}

function createCipher(): SecretCipher {
  if (process.platform !== 'linux') return safeStorage
  return {
    isAsyncEncryptionAvailable: async () => await safeStorage.isAsyncEncryptionAvailable() &&
      !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()),
    encryptStringAsync: value => safeStorage.encryptStringAsync(value),
    decryptStringAsync: data => safeStorage.decryptStringAsync(data),
  }
}

const gotLock = testHome ? true : app.requestSingleInstanceLock()
if (!gotLock) app.quit()

let mainWindow: BrowserWindow | undefined
let keys: KeyStore
let readingConnections: Promise<void> | undefined
let connectionActivity: ConnectionActivity = 'idle'
let state: AppStateStore
let petService: PetCatalogService
let skillService: SkillCatalogService
let attachmentService: AttachmentService
let worker: AgentWorkerHost
let authClient: YituoDeviceAuthClient
let authState: DeviceAuthState = { phase: 'idle' }
let cachedTokensMeta: PublicTokenInfo[] = []
let cachedModels: ModelDescriptor[] = []
let cachedPricing: PricingCatalog = createFallbackPricingCatalog()
let cachedGlobalMemories: GlobalMemoryItem[] = []
let memoryError: string | undefined
let origin = YITUO_PROD_ORIGIN

interface StoredManualToken {
  id: string
  label: string
  group: string
  apiKey: string
  baseUrl: string
}

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

function openTrustedExternal(rawUrl: string): Promise<void> {
  const url = new URL(rawUrl)
  const trusted = new URL(origin)
  const devLoopback =
    isDevSandbox &&
    url.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    url.origin === trusted.origin
  if ((!devLoopback && (url.protocol !== 'https:' || url.origin !== trusted.origin)) || url.username || url.password) {
    throw new Error('已阻止不受信任的外链')
  }
  if (isDevSandbox && process.env.YITUO_WORK_NO_EXTERNAL_OPEN === '1') {
    return Promise.resolve()
  }
  return shell.openExternal(url.href)
}

async function trackStorage(activity: 'reading' | 'saving', work: () => Promise<void>): Promise<void> {
  const timer = setTimeout(() => {
    connectionActivity = activity
    send('auth:storage-activity', activity)
  }, 1800)
  try {
    await work()
  } finally {
    clearTimeout(timer)
    if (connectionActivity !== 'idle') {
      connectionActivity = 'idle'
      send('auth:storage-activity', connectionActivity)
    }
  }
}

function loadConnections(): Promise<void> {
  readingConnections ??= trackStorage('reading', restoreConnections).finally(() => {
    readingConnections = undefined
  })
  return readingConnections
}

async function restoreConnections(): Promise<void> {
  keys = await KeyStore.open(app.getPath('userData'), createCipher())
  const user = keys.getJson<YituoAuthUser>('auth:user')
  if (keys.unreadable) {
    authState = { phase: 'error', code: 'storage_unreadable', message: CONNECTION_READ_ERROR }
  } else if (user && keys.get('auth:key')) {
    authState = { phase: 'authenticated', user, group: keys.get('auth:group') || 'default' }
  } else {
    authState = { phase: 'idle' }
  }
}

async function saveConnections(update: () => Promise<void>): Promise<void> {
  keys.assertReadable()
  try {
    await trackStorage('saving', update)
  } catch (err) {
    if (keys.unreadable) {
      cachedTokensMeta = []
      cachedModels = []
      cachedPricing = createFallbackPricingCatalog()
      authState = { phase: 'error', code: 'storage_unreadable', message: '连接已变化，请重试读取' }
      send('auth:changed', authState)
    }
    throw err
  }
}

function readTokenPool(): TokenPoolEntry[] {
  const pool: TokenPoolEntry[] = []
  const primaryKey = keys.get('auth:key')
  const primaryGroup = keys.get('auth:group') || 'default'
  const primaryBase = keys.get('auth:base_url') || `${origin}/v1`
  if (primaryKey) {
    pool.push({
      id: 'primary',
      label: primaryGroup === 'default' ? '默认令牌' : `默认 · ${primaryGroup}`,
      group: primaryGroup,
      source: 'device-auth',
      apiKey: primaryKey,
      baseUrl: primaryBase,
    })
  }
  const manuals = keys.getJson<StoredManualToken[]>('tokens:manual') ?? []
  for (const m of manuals) {
    if (!m?.id || !m?.apiKey) continue
    pool.push({
      id: m.id,
      label: m.label || m.group || '扩展令牌',
      group: m.group || 'default',
      source: 'manual',
      apiKey: m.apiKey,
      baseUrl: m.baseUrl || `${origin}/v1`,
    })
  }
  return pool
}

function sanitizeCustomBaseUrl(raw?: string): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) return `${origin}/v1`
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('请输入有效的网关地址（如 https://api.openai.com/v1）')
  }
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('仅支持 HTTPS 网关地址（本地开发支持 http://localhost / 127.0.0.1）')
  }
  if (parsed.username || parsed.password) {
    throw new Error('网关地址不允许包含嵌入式账号密码')
  }
  return parsed.href.replace(/\/+$/, '')
}

function currentPoolTopology(): ModelPoolTopology {
  return computeModelPoolTopology(cachedModels, cachedPricing, routingPreferences(state.settings))
}

function currentHelperModel(): ModelDescriptor | undefined {
  const { helperModelId, helperTokenId } = state.settings
  const options = routingPreferences(state.settings)
  const eligible = helperTokenId ? cachedModels : cachedModels.filter(model => matchesConnection(model, options))
  return selectCheapHelperModel(eligible, cachedPricing, helperModelId, helperTokenId)
}

async function refreshPoolModelsAndPricing(): Promise<{
  tokens: PublicTokenInfo[]
  models: ModelDescriptor[]
  pricing: PricingCatalog
  helperModel?: ModelDescriptor
  poolTopology: ModelPoolTopology
}> {
  const pool = readTokenPool()
  const signal = AbortSignal.timeout(8_000)
  const [pricing, results] = await Promise.all([
    pool.some(token => URL.parse(token.baseUrl)?.origin === origin)
      ? fetchYituoPricingCatalog(origin, fetch, signal) : createFallbackPricingCatalog(),
    Promise.allSettled(pool.map(entry => discoverModelsForToken(entry, fetch, signal))),
  ])
  cachedPricing = pricing

  const tokensMeta: PublicTokenInfo[] = []
  const models: ModelDescriptor[] = []
  const seenKey = new Set<string>()
  for (const [index, result] of results.entries()) {
    const entry = pool[index]!
    const meta = {
      id: entry.id,
      label: entry.label,
      group: entry.group,
      source: entry.source,
      maskedKey: maskApiKey(entry.apiKey),
    }
    if (result.status === 'rejected') {
      const errorMessage = result.reason?.name === 'TimeoutError' ? '连接超时，请刷新' : '拉取模型失败'
      tokensMeta.push({ ...meta, modelCount: 0, status: 'error', errorMessage })
      continue
    }
    for (const model of result.value) {
      const dedupeKey = model.tokenId + ':' + model.id
      if (seenKey.has(dedupeKey)) continue
      seenKey.add(dedupeKey)
      models.push(model)
    }
    tokensMeta.push({ ...meta, modelCount: result.value.length, status: 'ok' })
  }

  cachedTokensMeta = tokensMeta
  cachedModels = models
  return { tokens: tokensMeta, models, pricing, helperModel: currentHelperModel(), poolTopology: currentPoolTopology() }
}

function resolveBinding(modelId: string, tokenId: string, thinkingLevel: SendPromptInput['thinkingLevel']): ActiveModelBinding {
  const model = cachedModels.find(m => m.id === modelId && m.tokenId === tokenId)
  const token = model && readTokenPool().find(t => t.id === tokenId)
  if (!model || !token) throw new Error('模型连接已失效，请重新选择')
  return { model, token, thinkingLevel: model.supportsReasoning ? thinkingLevel : 'off' }
}

function previousBinding(thread: ThreadSummary): ActiveModelBinding | undefined {
  const model = cachedModels.find(m => m.id === thread.lastModelId && m.tokenId === thread.lastTokenId)
  const token = model && readTokenPool().find(t => t.id === model.tokenId)
  return model && token ? { model, token, thinkingLevel: thread.lastThinkingLevel ?? 'off' } : undefined
}

function routingFor(mode: RoutingMode): RoutingPool | undefined {
  if (mode !== 'auto' && mode !== 'brain-collab') return
  if (!currentPoolTopology().brain) throw new Error('指定连接不可用，请重新选择模型')
  return {
    mode, models: cachedModels, tokensPool: readTokenPool(), catalog: cachedPricing,
    ...routingPreferences(state.settings),
  }
}

const changingThreads = new Set<string>()

function requireOpenThread(threadId: string) {
  if (changingThreads.has(threadId)) throw new Error('正在整理会话')
  return resolveThreadAndCwd(threadId)
}

function resolveThreadAndCwd(threadId: string): { thread: ThreadSummary; cwd: string } {
  const thread = state.threads.find((t) => t.id === threadId)
  if (!thread) throw new Error('未找到目标会话')
  const project = state.projects.find((p) => p.id === thread.projectId)
  if (!project?.path) throw new Error('未找到会话所属项目')
  return { thread, cwd: project.path }
}

function ensureDefaultProjectAndThread(): void {
  for (const thread of [...state.threads]) {
    if (thread.messageCount === 0 && thread.title === '新对话') {
      state.upsertThread({ ...thread, title: '新会话' })
    }
  }
  const restoring = state.needsRecovery && state.threads.length === 0
  const defaultPath = testHome ? join(testHome, 'workspace') : app.isPackaged ? join(app.getPath('userData'), 'workspace') : process.cwd()
  if (state.projects.length === 0 || restoring) {
    mkdirSync(defaultPath, { recursive: true })
    const project: ProjectInfo = {
      id: `proj_${randomUUID().slice(0, 8)}`,
      name: basename(defaultPath) || '默认工作区',
      path: defaultPath,
      createdAt: new Date().toISOString(),
    }
    state.upsertProject(project)
  }
  if (state.threads.length === 0) {
    const project = restoring ? state.projects.find(p => p.path === defaultPath)! : state.projects[0]!
    const id = `th_${randomUUID().slice(0, 8)}`
    const sessionPath = join(app.getPath('userData'), 'sessions', `${id}.jsonl`)
    const thread: ThreadSummary = {
      id,
      projectId: project.id,
      title: '新会话',
      sessionPath,
      updatedAt: new Date().toISOString(),
      messageCount: 0,
    }
    state.upsertThread(thread)
    state.setActiveThread(thread.id)
  }
}

async function buildBootstrap(): Promise<BootstrapPayload> {
  ensureDefaultProjectAndThread()
  const activeId = state.activeThreadId
  const current = activeId ? resolveThreadAndCwd(activeId) : null
  const activity = current ? await worker.call<Pick<BootstrapPayload, 'activeSnapshot' | 'runningThreads' | 'awaitingApproval'>>(
    'load-workbench', current,
  ) : { activeSnapshot: null, runningThreads: [], awaitingApproval: [] }
  return {
    version: app.getVersion(),
    appId: APP_ID,
    appName: APP_NAME,
    isDev: isDevSandbox,
    auth: authState,
    tokens: cachedTokensMeta,
    models: cachedModels,
    pricing: cachedPricing,
    helperModel: currentHelperModel(),
    poolTopology: currentPoolTopology(),
    projects: state.projects,
    threads: state.threads,
    archivedThreads: state.archivedThreads,
    activeThreadId: activeId,
    ...activity,
    globalMemories: cachedGlobalMemories,
    memoryError,
    recoveryNotice: state.recoveryNotice,
    settings: state.settings,
    pets: petService.listPets(),
    skills: skillService.listSkills(current?.cwd, state.settings.disabledSkillIds),
  }
}

async function decodeAvatarToDataUrl(filePath: string): Promise<string> {
  const st = statSync(filePath)
  if (!st.isFile()) {
    throw new Error('请选择有效的图片文件')
  }
  if (st.size <= 0 || st.size > MAX_AVATAR_BYTES) {
    throw new Error('头像图片大小不能超过 5MB')
  }

  let image = nativeImage.createFromPath(filePath)

  // 若系统 nativeImage 暂不直接解码 WebP，在 macOS 上用内置 sips 转临时 PNG 后再缩放
  if (image.isEmpty() && process.platform === 'darwin' && extname(filePath).toLowerCase() === '.webp') {
    const tmpDir = mkdtempSync(join(tmpdir(), 'yituo-avatar-'))
    const convertedPath = join(tmpDir, 'avatar.png')
    try {
      await execFileAsync('sips', ['-s', 'format', 'png', filePath, '--out', convertedPath], {
        maxBuffer: 1024 * 1024,
      })
      image = nativeImage.createFromPath(convertedPath)
    } catch {
      // 回落下方统一空图报错
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  if (image.isEmpty()) {
    throw new Error('无法解析所选图片，请选择有效的 PNG、JPG 或 WebP 文件')
  }

  const { width, height } = image.getSize()
  let square = image
  if (width > 0 && height > 0 && width !== height) {
    const side = Math.min(width, height)
    square = image.crop({
      x: Math.floor((width - side) / 2),
      y: Math.floor((height - side) / 2),
      width: side,
      height: side,
    })
  }

  const pngBuf = square.resize({ width: 128, height: 128, quality: 'good' }).toPNG()
  if (pngBuf.length === 0) {
    throw new Error('头像编码失败，请重试其他图片')
  }
  return `data:image/png;base64,${pngBuf.toString('base64')}`
}

function registerPetProtocol(): void {
  protocol.handle(PET_PROTOCOL_SCHEME, async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 })
    }
    let parsed: URL
    try {
      parsed = new URL(request.url)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }
    if (parsed.protocol !== `${PET_PROTOCOL_SCHEME}:` || parsed.hostname !== 'asset') {
      return new Response('Not Found', { status: 404 })
    }

    const segments = parsed.pathname.split('/').filter(Boolean)
    if (segments.length !== 2) {
      return new Response('Not Found', { status: 404 })
    }

    let petId: string
    let fileName: string
    try {
      petId = decodeURIComponent(segments[0]!)
      fileName = decodeURIComponent(segments[1]!)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }

    const spritePath = petService.resolveSpritePath(petId, fileName)
    if (!spritePath) {
      return new Response('Not Found', { status: 404 })
    }

    try {
      const buf = await readFile(spritePath)
      const cacheControl = petService.isCustomSpritePath(spritePath)
        ? 'no-cache'
        : 'public, max-age=86400'
      return new Response(request.method === 'HEAD' ? null : new Uint8Array(buf), {
        status: 200,
        headers: {
          'Content-Type': getSpriteContentType(spritePath),
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch {
      return new Response('Not Found', { status: 404 })
    }
  })
}

function registerAttachmentProtocol(): void {
  protocol.handle(ATTACHMENT_PROTOCOL_SCHEME, async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 })
    }
    let parsed: URL
    try {
      parsed = new URL(request.url)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }
    if (parsed.protocol !== `${ATTACHMENT_PROTOCOL_SCHEME}:` || parsed.hostname !== 'asset') {
      return new Response('Not Found', { status: 404 })
    }

    const segments = parsed.pathname.split('/').filter(Boolean)
    if (segments.length !== 2) {
      return new Response('Not Found', { status: 404 })
    }

    let threadId: string
    let fileName: string
    try {
      threadId = decodeURIComponent(segments[0]!)
      fileName = decodeURIComponent(segments[1]!)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }

    const filePath = attachmentService.resolveAttachmentPath(threadId, fileName)
    if (!filePath) {
      return new Response('Not Found', { status: 404 })
    }

    try {
      const st = statSync(filePath)
      const headers = {
        'Content-Type': getAttachmentContentType(filePath),
        'Content-Length': String(st.size),
        'Cache-Control': 'private, max-age=86400, immutable',
        'X-Content-Type-Options': 'nosniff',
      }
      if (request.method === 'HEAD') {
        return new Response(null, { status: 200, headers })
      }
      const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream
      return new Response(stream, { status: 200, headers })
    } catch {
      return new Response('Not Found', { status: 404 })
    }
  })
}

function handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      throw new Error('已拒绝未知来源的 IPC 请求')
    }
    if ((!keys || readingConnections) && channel !== 'app:bootstrap') {
      throw new Error('正在读取连接，请稍后重试')
    }
    return listener(event, ...args)
  })
}

function registerIpc(): void {
  let initializing: Promise<BootstrapPayload> | undefined
  async function initialize(): Promise<BootstrapPayload> {
    if (!keys || readingConnections) await loadConnections()
    if (readTokenPool().length > 0 && cachedTokensMeta.length === 0) {
      await refreshPoolModelsAndPricing()
    }
    return buildBootstrap()
  }

  handle('app:bootstrap', () => {
    send('auth:storage-activity', connectionActivity)
    initializing ??= initialize().finally(() => { initializing = undefined })
    return initializing
  })

  handle('auth:retry-storage', async () => {
    if (keys.unreadable) {
      await loadConnections()
      if (readTokenPool().length) await refreshPoolModelsAndPricing()
    }
    return buildBootstrap()
  })

  handle('auth:backup-storage', async () => {
    keys.backupUnreadable()
    await loadConnections()
    return buildBootstrap()
  })

  handle('auth:start', async (_e, entry) => {
    keys.assertReadable()
    const mode = entry === 'register' ? 'register' : 'login'
    const res = await authClient.start(mode)
    return { userCode: res.userCode }
  })

  handle('auth:reopen', async (_e, entry) => {
    await authClient.openWaitingEntry(entry === 'register' ? 'register' : 'login')
  })

  handle('auth:cancel', async () => {
    await authClient.cancel()
  })

  handle('auth:login-byok', async (_e, raw) => {
    keys.assertReadable()
    const input = (raw ?? {}) as LoginByokInput
    const apiKey = String(input.apiKey ?? '').trim()
    if (apiKey.length < 8) {
      throw new Error('请输入有效的 API Key')
    }
    const baseUrl = sanitizeCustomBaseUrl(input.baseUrl)
    const host = new URL(baseUrl).hostname
    const label = String(input.label ?? '').trim() || host
    const testEntry: TokenPoolEntry = {
      id: 'primary',
      label,
      group: 'byok',
      source: 'manual',
      apiKey,
      baseUrl,
    }
    const discovered = await discoverModelsForToken(testEntry, fetch, AbortSignal.timeout(12_000))
    if (discovered.length === 0) {
      throw new Error('该 API 密钥下未发现可用模型，请检查网关地址与密钥权限')
    }
    const localUser: YituoAuthUser = {
      id: 0,
      username: label,
      display_name: label,
    }
    await saveConnections(() => keys.setEntries({
      'auth:key': apiKey,
      'auth:base_url': baseUrl,
      'auth:group': 'byok',
      'auth:user': JSON.stringify(localUser),
    }))
    authState = { phase: 'authenticated', user: localUser, group: 'byok' }
    await refreshPoolModelsAndPricing()
    send('auth:changed', authState)
    return buildBootstrap()
  })

  handle('auth:logout', async () => {
    await authClient.cancel()
    await saveConnections(() => keys.delete('auth:key', 'auth:user', 'auth:group', 'auth:base_url'))
    authState = { phase: 'idle' }
    send('auth:changed', authState)
    await refreshPoolModelsAndPricing()
    return buildBootstrap()
  })

  handle('tokens:add-manual', async (_e, raw) => {
    keys.assertReadable()
    const input = (raw ?? {}) as AddManualTokenInput
    const apiKey = String(input.apiKey ?? '').trim()
    const label = String(input.label ?? '').trim()
    const group = String(input.group ?? '').trim() || 'default'
    if (apiKey.length < 8) {
      throw new Error('请输入有效的 API 令牌')
    }
    const baseUrl = sanitizeCustomBaseUrl(input.baseUrl)
    // 验证该扩展令牌可用后再安全落盘
    const testEntry: TokenPoolEntry = {
      id: `ext_${randomUUID().slice(0, 6)}`,
      label: label || `扩展 · ${group}`,
      group,
      source: 'manual',
      apiKey,
      baseUrl,
    }
    const discovered = await discoverModelsForToken(testEntry, fetch, AbortSignal.timeout(12_000))
    if (discovered.length === 0) {
      throw new Error('该令牌下未发现可用模型')
    }
    const manuals = keys.getJson<StoredManualToken[]>('tokens:manual') ?? []
    manuals.push({
      id: testEntry.id,
      label: testEntry.label,
      group: testEntry.group,
      apiKey,
      baseUrl,
    })
    await saveConnections(() => keys.setJson('tokens:manual', manuals))
    await refreshPoolModelsAndPricing()
    return buildBootstrap()
  })

  handle('tokens:remove-manual', async (_e, tokenId) => {
    const id = String(tokenId ?? '')
    const manuals = (keys.getJson<StoredManualToken[]>('tokens:manual') ?? []).filter((m) => m.id !== id)
    await saveConnections(() => keys.setJson('tokens:manual', manuals))
    await refreshPoolModelsAndPricing()
    return buildBootstrap()
  })

  handle('models:refresh', async () => refreshPoolModelsAndPricing())

  handle('projects:add', async (_e, dirPath) => {
    let selectedPath = typeof dirPath === 'string' && dirPath.trim() ? resolve(dirPath.trim()) : ''
    if (!selectedPath) {
      const picked = await dialog.showOpenDialog(mainWindow!, {
        title: '选择工作区',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (picked.canceled || !picked.filePaths[0]) {
        return buildBootstrap()
      }
      selectedPath = picked.filePaths[0]
    }
    mkdirSync(selectedPath, { recursive: true })
    selectedPath = realpathSync(selectedPath)
    const project: ProjectInfo = {
      id: `proj_${randomUUID().slice(0, 8)}`,
      name: basename(selectedPath) || selectedPath,
      path: selectedPath,
      createdAt: new Date().toISOString(),
    }
    state.upsertProject(project)
    return buildBootstrap()
  })

  handle('threads:create', async (_e, projectId, title) => {
    const pid = String(projectId ?? state.projects[0]?.id ?? '')
    const project = state.projects.find((p) => p.id === pid)
    if (!project) throw new Error('请先添加工作区')
    const id = `th_${randomUUID().slice(0, 8)}`
    const sessionPath = join(app.getPath('userData'), 'sessions', `${id}.jsonl`)
    const thread: ThreadSummary = {
      id,
      projectId: project.id,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 48) : '新会话',
      sessionPath,
      updatedAt: new Date().toISOString(),
      messageCount: 0,
    }
    state.upsertThread(thread)
    state.setActiveThread(thread.id)
    const snapshot = await worker.call<ThreadSnapshot>('load-thread', { thread, cwd: project.path })
    return { thread, snapshot }
  })

  handle('threads:get', async (_e, threadId) =>
    worker.call<ThreadSnapshot>('load-thread', resolveThreadAndCwd(String(threadId))),
  )

  handle('threads:select', async (_e, threadId) => {
    const { thread, cwd } = requireOpenThread(String(threadId))
    state.setActiveThread(thread.id)
    return worker.call<ThreadSnapshot>('load-thread', { thread, cwd })
  })

  handle('threads:archive', async (_e, threadId, archived) => {
    const id = String(threadId)
    if (typeof archived !== 'boolean' || changingThreads.has(id)) throw new Error('正在整理会话')
    changingThreads.add(id)
    try {
      if (archived && state.threads.some(t => t.id === id)) await worker.call('close-thread', { threadId: id })
      state.setThreadArchived(id, archived)
    } finally {
      changingThreads.delete(id)
    }
    return buildBootstrap()
  })

  handle('threads:delete', async (_e, threadId) => {
    const id = String(threadId)
    const thread = state.archivedThreads.find(t => t.id === id)
    if (!thread || changingThreads.has(id)) throw new Error('请先归档会话')
    changingThreads.add(id)
    try {
      if (!mainWindow) throw new Error('无法打开确认窗口')
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'warning', message: '移到系统回收站？',
        detail: '会话、附件和日志一起移走。已保存的记忆保留。',
        buttons: ['取消', '移走会话'], cancelId: 0, defaultId: 0,
      })
      if (result.response === 1) {
        await trashArchivedThread(app.getPath('userData'), thread, path => shell.trashItem(path))
        state.deleteThread(id)
      }
    } finally {
      changingThreads.delete(id)
    }
    return buildBootstrap()
  })

  handle('agent:send', async (_e, raw) => {
    const input = raw as SendPromptInput
    const { thread, cwd } = requireOpenThread(input.threadId)
    const binding = resolveBinding(input.modelId, input.tokenId, input.thinkingLevel)
    const attachments = Array.isArray(input.attachments) ? input.attachments : []
    const rawInvokedSkills = Array.isArray(input.invokedSkills)
      ? (input.invokedSkills as SkillInvocationRef[])
      : []
    const skillEntries = skillService.resolveEntriesByIds(
      rawInvokedSkills.map((s) => s.id),
      cwd,
      state.settings.disabledSkillIds,
    )
    const allowedIds = new Set(skillEntries.map((s) => s.id))
    const invokedSkills = rawInvokedSkills.filter((s) => allowedIds.has(s.id))
    const trimmedText = String(input.text ?? '').trim()
    const nextTitle =
      (thread.title === '新会话' || thread.title === '新对话') &&
      (trimmedText || attachments.length > 0 || invokedSkills.length > 0)
        ? trimmedText
          ? trimmedText.replace(/\s+/g, ' ').slice(0, 32)
          : invokedSkills.length > 0
            ? `/${invokedSkills[0]!.command}`.slice(0, 32)
            : `附件：${attachments[0]!.name}`.slice(0, 32)
        : thread.title
    if (!trimmedText && !attachments.length && !invokedSkills.length) throw new Error('请输入任务')
    const routingMode = input.routingMode ?? thread.selection?.routingMode ?? state.settings.routingMode
    const selection = {
      modelId: binding.model.id, tokenId: binding.token.id, thinkingLevel: binding.thinkingLevel, routingMode,
    }
    await worker.call('send-prompt', {
      thread, cwd, text: trimmedText, attachments, skillEntries, invokedSkills, binding,
      previousBinding: previousBinding(thread), routing: routingFor(routingMode),
    })
    const updated = {
      ...resolveThreadAndCwd(thread.id).thread, title: nextTitle, updatedAt: new Date().toISOString(),
      messageCount: thread.messageCount + 1, selection,
    }
    state.upsertThread(updated)
    return updated
  })

  handle('agent:continue', async (_e, raw) => {
    const input = raw as Omit<SendPromptInput, 'text'>
    const { thread, cwd } = requireOpenThread(input.threadId)
    const previous = previousBinding(thread)
    const mode = input.routingMode ?? thread.selection?.routingMode ?? 'manual'
    const binding = mode !== 'manual' && previous ? previous :
      resolveBinding(input.modelId, input.tokenId, input.thinkingLevel)
    const skillEntries = skillService.resolveEntriesByIds(
      (input.invokedSkills ?? []).map(s => s.id), cwd, state.settings.disabledSkillIds,
    )
    await worker.call('continue-thread', {
      thread, cwd, binding, previousBinding: previous, routing: routingFor(mode), skillEntries,
    })
  })

  handle('agent:abort', async (_e, threadId) => {
    await worker.call('abort-thread', { threadId: String(threadId) })
  })

  handle('agent:switch-model', async (_e, raw) => {
    const input = raw as SwitchModelInput
    const { thread, cwd } = requireOpenThread(input.threadId)
    const binding = resolveBinding(input.modelId, input.tokenId, input.thinkingLevel)
    const routingMode = input.routingMode ?? 'manual'
    const result = await worker.call<{ coldCacheEstimatedTokens: number }>('switch-model', {
      thread, cwd, binding, previousBinding: previousBinding(thread), modeOnly: routingMode !== 'manual',
    })
    state.upsertThread({
      ...thread,
      selection: { modelId: binding.model.id, tokenId: binding.token.id, thinkingLevel: binding.thinkingLevel, routingMode },
      ...(routingMode !== 'manual' ? {} : {
        lastModelId: binding.model.id, lastTokenId: binding.token.id, lastVendor: binding.model.vendor,
        lastTokenLabel: binding.token.label, lastThinkingLevel: binding.thinkingLevel,
      }),
    })
    return result
  })

  handle('agent:compact', async (_e, threadId) => {
    const { thread, cwd } = requireOpenThread(String(threadId))
    const manual = (thread.selection?.routingMode ?? state.settings.routingMode) === 'manual'
    const { modelId, tokenId } = thread.selection ?? { modelId: thread.lastModelId, tokenId: thread.lastTokenId }
    const helper = manual
      ? cachedModels.find(m => m.id === modelId && m.tokenId === tokenId)
      : currentHelperModel()
    const helperBinding = helper && resolveBinding(helper.id, helper.tokenId, 'off')
    return worker.call<CompactThreadResult>('compact-thread', { thread, cwd, helperBinding })
  })

  handle('agent:abort-compact', async (_e, threadId) => {
    await worker.call('abort-compact', { threadId: String(threadId) })
  })

  handle('skills:list', (_e, threadId) => {
    let cwd: string | undefined
    if (typeof threadId === 'string' && threadId.trim()) {
      try {
        cwd = resolveThreadAndCwd(threadId).cwd
      } catch {
        cwd = undefined
      }
    } else if (state.activeThreadId) {
      try {
        cwd = resolveThreadAndCwd(state.activeThreadId).cwd
      } catch {
        cwd = undefined
      }
    }
    return skillService.listSkills(cwd, state.settings.disabledSkillIds)
  })

  handle('agent:estimate-cost', async (_e, raw) => {
    const input = raw as EstimateCostInput
    const { thread, cwd } = requireOpenThread(input.threadId)
    const targetModel = cachedModels.find(m => m.id === input.modelId && m.tokenId === input.tokenId)
    if (!targetModel) throw new Error('暂无可用模型')
    const helperModel = input.useCheapModel ? currentHelperModel() : undefined
    if (input.useCheapModel && (!helperModel || input.helper?.modelId !== helperModel.id ||
        input.helper.tokenId !== helperModel.tokenId)) {
      throw new Error('辅助连接已变化，请重新选择')
    }
    const helperToken = helperModel && readTokenPool().find(t => t.id === helperModel.tokenId)
    const skillIds = Array.isArray(input.invokedSkillIds) ? input.invokedSkillIds.map(String) : []
    const activeSkills = skillService.resolveEntriesByIds(skillIds, cwd, state.settings.disabledSkillIds)
    const extraSystemTokens = estimateInvokedSkillsTokens(activeSkills)
    return worker.call<TurnCostEstimate>('estimate-cost', {
      thread,
      cwd,
      draftText: input.draftText,
      draftAttachments: Array.isArray(input.attachments) ? input.attachments : [],
      extraSystemTokens,
      routing: routingFor(input.routingMode ?? thread.selection?.routingMode ?? state.settings.routingMode),
      invokedSkills: activeSkills.map(skill => toSkillInvocationRef(skill, 'manual')),
      targetModel,
      catalog: cachedPricing,
      allModels: cachedModels,
      useCheapModel: Boolean(input.useCheapModel),
      helperModel,
      helperToken,
    })
  })

  handle('agent:resolve-approval', async (_e, threadId, toolCallId, decision) => {
    await worker.call('resolve-approval', {
      threadId: String(threadId),
      toolCallId: String(toolCallId),
      decision: decision as ToolApprovalDecision,
    })
  })

  handle('memory:update-working', async (_e, threadId, memory) => {
    const { thread, cwd } = requireOpenThread(String(threadId))
    return worker.call<WorkingMemory>('update-working-memory', { thread, cwd, memory })
  })

  handle('memory:add-global', async (_e, input) => {
    const { scope, content, threadId } = input as { scope: string; content: string; threadId?: string }
    if (scope !== 'project' && scope !== 'global') throw new Error('请选择记忆范围')
    const projectPath = scope === 'project' ? resolveThreadAndCwd(threadId ?? '').cwd : undefined
    cachedGlobalMemories = await worker.call<GlobalMemoryItem[]>('memory-add', { scope, content, threadId, projectPath })
    return cachedGlobalMemories
  })

  handle('memory:update-global', async (_e, id, content) => {
    cachedGlobalMemories = await worker.call<GlobalMemoryItem[]>('memory-update', { id, content })
    return cachedGlobalMemories
  })

  handle('memory:approve-global', async (_e, id) => {
    cachedGlobalMemories = await worker.call<GlobalMemoryItem[]>('memory-approve', { id })
    return cachedGlobalMemories
  })

  handle('memory:delete-global', async (_e, id) => {
    cachedGlobalMemories = await worker.call<GlobalMemoryItem[]>('memory-delete', { id })
    return cachedGlobalMemories
  })

  handle('memory:restore-global', async (_e, id) => {
    cachedGlobalMemories = await worker.call<GlobalMemoryItem[]>('memory-restore', { id })
    return cachedGlobalMemories
  })

  let settingsQueue = Promise.resolve()
  handle('settings:update', async (_e, partial) => {
    const update = settingsQueue.then(async () => {
      const previous = state.settings
      const next = state.updateSettings(partial as Partial<AppSettings>)
      if (next.approvalMode !== previous.approvalMode || next.globalMemoryMode !== previous.globalMemoryMode) {
        try {
          await worker.call('configure', {
            userDataDir: app.getPath('userData'),
            approvalMode: next.approvalMode,
            globalMemoryMode: next.globalMemoryMode,
          })
        } catch (error) {
          state.updateSettings({ ...previous, userAvatarDataUrl: state.settings.userAvatarDataUrl })
          throw error
        }
      }
      return state.settings
    })
    settingsQueue = update.then(() => undefined, () => undefined)
    return update
  })

  handle('pets:list', () => petService.listPets())

  handle('pets:import', async () => petService.importFromDirectoryOrZip(mainWindow))

  handle('account:pick-avatar', async () => {
    const picked = await dialog.showOpenDialog(mainWindow!, {
      title: '选择头像图片',
      properties: ['openFile'],
      filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    })
    if (picked.canceled || !picked.filePaths[0]) {
      return state.settings
    }
    const userAvatarDataUrl = await decodeAvatarToDataUrl(picked.filePaths[0])
    return state.updateSettings({ userAvatarDataUrl })
  })

  handle('account:clear-avatar', () => state.updateSettings({ userAvatarDataUrl: '' }))

  handle('attachments:pick', async (_e, threadId) => {
    const { thread } = requireOpenThread(String(threadId))
    return attachmentService.pickAttachments(thread.id, mainWindow)
  })

  handle('attachments:ingest-paths', async (_e, threadId, paths) => {
    const { thread } = requireOpenThread(String(threadId))
    return attachmentService.ingestPaths(thread.id, Array.isArray(paths) ? paths.map(String) : [])
  })

  handle('attachments:ingest-buffer', async (_e, threadId, input) => {
    const { thread } = requireOpenThread(String(threadId))
    return attachmentService.ingestBuffer(thread.id, input as IngestBufferInput)
  })

  if (isDevSandbox) {
    handle('debug:crash-worker', async () => {
      await worker.call('debug-crash')
    })
  }
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 360,
    minHeight: 560,
    show: false,
    title: APP_NAME,
    backgroundColor: '#ffffff',
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  })

  win.once('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))

  if (process.env.ELECTRON_RENDERER_URL && !app.isPackaged) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return win
}

app.on('second-instance', () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

app.on('before-quit', () => {
  void authClient?.cancel()
  worker?.dispose()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || isDevSandbox) {
    app.quit()
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    mainWindow = createWindow()
  }
})

if (gotLock) {
  void app.whenReady().then(async () => {
    const hasCustomUserDataArg = process.argv.some((arg) => arg.startsWith('--user-data-dir='))
    if (!testHome && !hasCustomUserDataArg) {
      app.setPath('userData', join(app.getPath('appData'), 'YituoWork'))
    }
    origin = resolveOrigin()
    const userDataDir = app.getPath('userData')
    state = new AppStateStore(userDataDir)
    petService = new PetCatalogService(userDataDir)
    skillService = new SkillCatalogService({
      ...(testHome ? { userSkillsDir: join(testHome, '.yituo-work-skills') } : {}),
    })
    attachmentService = new AttachmentService(userDataDir)
    registerPetProtocol()
    registerAttachmentProtocol()

    authClient = new YituoDeviceAuthClient(
      {
        appId: APP_ID,
        appName: APP_NAME,
        inviteUrl: INVITE_URL,
        origin,
      },
      {
        onState: (next) => {
          if (keys?.unreadable) return
          authState = next
          send('auth:changed', next)
        },
        onSaveGrant: async (grant) => {
          await saveConnections(() => keys.setEntries({
            'auth:key': grant.apiKey,
            'auth:base_url': grant.baseUrl,
            'auth:group': grant.group,
            'auth:user': JSON.stringify(grant.user),
          }))
          await refreshPoolModelsAndPricing()
        },
        openExternal: openTrustedExternal,
      },
    )

    const workerScript = join(__dirname, 'worker.js')
    worker = new AgentWorkerHost(workerScript, {
      onConfigured: data => {
        cachedGlobalMemories = data.globalMemories
        memoryError = data.memoryError
        send('memory:global-changed', { globalMemories: cachedGlobalMemories, memoryError })
      },
      onAgentEvent: env => {
        const event = env.event
        if (event.type === 'turn_start') {
          const th = state.threads.find(t => t.id === env.threadId)
          if (th && (th.lastModelId !== event.model || th.lastTokenId !== event.tokenId ||
            th.lastThinkingLevel !== event.thinkingLevel)) {
            state.upsertThread({ ...th, lastModelId: event.model, lastTokenId: event.tokenId,
              lastVendor: event.vendor, lastTokenLabel: event.tokenLabel, lastThinkingLevel: event.thinkingLevel })
          }
        }
        send('worker:event', env)
      },
      onApprovalRequest: (req) => send('worker:approval', req),
      onGlobalMemoryChanged: (items) => {
        cachedGlobalMemories = items
        send('memory:global-changed', { globalMemories: items, memoryError })
      },
      onStatus: (status) => send('worker:status', status),
    })

    await worker.start({
      userDataDir,
      approvalMode: state.settings.approvalMode,
      globalMemoryMode: state.settings.globalMemoryMode,
    })

    if (state.needsRecovery) state.recover(await worker.call<RecoveredIndex>('recover-index'))

    registerIpc()
    mainWindow = createWindow()
  })
}
