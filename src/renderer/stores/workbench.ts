import { create } from 'zustand'
import type {
  AttachmentRef,
  DeviceAuthState,
  GlobalMemoryItem,
  ModelDescriptor,
  PricingCatalog,
  ThinkingLevel,
  ToolApprovalDecision,
  TurnCostEstimate,
  WorkingMemory,
} from '@yituo-work/core'
import type {
  AddManualTokenInput,
  AppSettings,
  BootstrapPayload,
  CompactionProgressPayload,
  LoginByokInput,
  ModelPoolTopology,
  PendingApprovalEnvelope,
  PetItem,
  ProjectInfo,
  PublicTokenInfo,
  RouteEventPayload,
  RoutingMode,
  SkillDescriptor,
  SkillInvocationRef,
  ThreadSnapshot,
  ThreadSummary,
  WorkerStreamEnvelope,
} from '../../shared/types'
import {
  matchSkillsByKeywords,
  parseLeadingSlashCommand,
  toSkillInvocationRef,
} from '../../shared/skills-matcher'

export type SettingsTab = 'general' | 'tokens' | 'plugins' | 'pets'

export interface CompactionLiveState {
  active: boolean
  threadId: string | null
  stage: CompactionProgressPayload['stage'] | null
  tokensBefore?: number
  tokensAfter?: number
  summarizedCount?: number
  keptCount?: number
  previewText?: string
  modelId?: string
  message?: string
}

export interface CompactNotice {
  kind: 'info' | 'success' | 'warn'
  text: string
  seq: number
}

export interface PetSignal {
  kind: 'jump' | 'wave'
  seq: number
}

export interface ActiveToolView {
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  chunks: string
  done: boolean
  isError: boolean
  durationMs?: number
  details?: Record<string, unknown>
}

interface WorkbenchState {
  ready: boolean
  isDev: boolean
  appName: string
  version: string
  auth: DeviceAuthState
  tokens: PublicTokenInfo[]
  models: ModelDescriptor[]
  pricing: PricingCatalog | null
  helperModel: ModelDescriptor | null
  poolTopology: ModelPoolTopology
  projects: ProjectInfo[]
  threads: ThreadSummary[]
  activeThreadId: string | null
  snapshot: ThreadSnapshot | null
  globalMemories: GlobalMemoryItem[]
  pets: PetItem[]
  skills: SkillDescriptor[]
  settings: AppSettings
  petSignal: PetSignal | null

  selectedModelId: string
  selectedTokenId: string
  thinkingLevel: ThinkingLevel
  draft: string
  pendingAttachments: AttachmentRef[]
  selectedSkills: SkillInvocationRef[]
  dismissedAutoSkillIds: string[]

  streamingText: string
  streamingThinking: string
  activeTools: ActiveToolView[]
  pendingApproval: PendingApprovalEnvelope | null
  lastRouteEvent: RouteEventPayload | null
  compactionState: CompactionLiveState
  compactNotice: CompactNotice | null
  workerNotice: string | null
  costEstimate: TurnCostEstimate | null
  refiningCost: boolean
  errorBanner: string | null

  rightTab: 'diff' | 'memory'
  rightOpen: boolean
  sidebarOpen: boolean
  settingsOpen: boolean
  settingsInitialFocus: SettingsTab

  init(): Promise<void>
  applyBootstrap(data: BootstrapPayload): void
  startAuth(entry: 'login' | 'register'): Promise<void>
  reopenAuth(entry: 'login' | 'register'): Promise<void>
  cancelAuth(): Promise<void>
  loginWithByok(input: LoginByokInput): Promise<void>
  logout(): Promise<void>

  addManualToken(input: AddManualTokenInput): Promise<void>
  removeManualToken(tokenId: string): Promise<void>
  refreshModels(): Promise<void>

  addProject(dirPath?: string): Promise<void>
  createThread(projectId: string): Promise<void>
  selectThread(threadId: string): Promise<void>
  deleteThread(threadId: string): Promise<void>

  setDraft(text: string): void
  appendDraftQuote(text: string): void
  addAttachmentsFromPicker(): Promise<void>
  addAttachmentsFromPaths(paths: string[]): Promise<void>
  addAttachmentFromBuffer(input: { name: string; mimeType: string; bytes: Uint8Array }): Promise<void>
  removePendingAttachment(id: string): void
  clearPendingAttachments(): void
  attachSkill(skill: SkillDescriptor, triggerMode?: SkillInvocationRef['triggerMode'], matchedKeyword?: string): void
  removeSelectedSkill(skillId: string): void
  dismissAutoSkill(skillId: string): void
  toggleSkillEnabled(skillId: string): Promise<void>
  refreshSkills(): Promise<void>
  executeActionCommand(command: string): Promise<void>
  selectModel(modelId: string, tokenId: string): Promise<void>
  setRoutingMode(mode: RoutingMode): Promise<void>
  setPreferredBrain(modelId: string, tokenId: string): Promise<void>
  setThinkingLevel(level: ThinkingLevel): void
  sendPrompt(): Promise<void>
  continueThread(): Promise<void>
  abortThread(): Promise<void>
  compactThread(): Promise<void>
  abortCompact(): Promise<void>
  refreshCostEstimate(useCheapModel?: boolean): Promise<void>
  resolveApproval(decision: ToolApprovalDecision): Promise<void>

  updateWorkingMemory(memory: WorkingMemory): Promise<void>
  addGlobalMemory(scope: 'global' | 'project', content: string): Promise<void>
  updateGlobalMemory(id: string, content: string): Promise<void>
  approveGlobalMemory(id: string): Promise<void>
  deleteGlobalMemory(id: string): Promise<void>
  updateSettings(partial: Partial<AppSettings>): Promise<void>
  refreshPets(): Promise<void>
  pickAvatar(): Promise<void>
  clearAvatar(): Promise<void>
  importPet(): Promise<{ pets: PetItem[]; importedId?: string }>

  setRightTab(tab: 'diff' | 'memory'): void
  toggleRightOpen(): void
  toggleRightTab(tab: 'diff' | 'memory'): void
  toggleSidebarOpen(): void
  openSettings(focus?: SettingsTab): void
  closeSettings(): void
  dismissError(): void

  handleWorkerEvent(env: WorkerStreamEnvelope): void
}

let unsubscribers: Array<() => void> = []
let petSignalCounter = 0
let compactNoticeCounter = 0
let compactNoticeTimer: ReturnType<typeof setTimeout> | null = null

const MIN_COMPACT_DWELL_MS = 280

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function emptyCompactionState(): CompactionLiveState {
  return {
    active: false,
    threadId: null,
    stage: null,
  }
}

function resolveEffectiveInvokedSkills(
  draft: string,
  skills: readonly SkillDescriptor[],
  selectedSkills: readonly SkillInvocationRef[],
  dismissedAutoSkillIds: readonly string[],
): SkillInvocationRef[] {
  const byId = new Map<string, SkillInvocationRef>()
  for (const s of selectedSkills) {
    const live = skills.find((item) => item.id === s.id && item.enabled)
    if (live && live.kind !== 'action') {
      byId.set(s.id, s)
    }
  }
  const exclude = new Set<string>([...byId.keys(), ...dismissedAutoSkillIds])
  const autoMatches = matchSkillsByKeywords(draft, skills, { excludeIds: exclude, maxMatches: 2 })
  for (const m of autoMatches) {
    byId.set(m.skill.id, toSkillInvocationRef(m.skill, 'keyword', m.matchedKeyword))
  }
  return [...byId.values()]
}

function nextPetSignal(kind: PetSignal['kind']): PetSignal {
  petSignalCounter += 1
  return { kind, seq: petSignalCounter }
}

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'system',
  approvalMode: 'auto-all',
  globalMemoryMode: 'auto',
  helperModelId: '',
  showColdCacheEstimate: true,
  petEnabled: true,
  petId: 'guga',
  petSize: 'md',
  userAvatarDataUrl: '',
  userDisplayName: '',
  disabledSkillIds: [],
  routingMode: 'manual',
  preferredBrainModelId: '',
  preferredBrainTokenId: '',
}

function mergePendingAttachments(
  prev: AttachmentRef[],
  incoming: AttachmentRef[],
): AttachmentRef[] {
  if (incoming.length === 0) return prev
  const seen = new Set(prev.map((a) => a.id))
  const next = [...prev]
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id)
      next.push(item)
    }
  }
  return next
}

function activeModelExists(
  models: ModelDescriptor[],
  selectedModelId: string,
  selectedTokenId: string,
): boolean {
  if (models.length === 0) return false
  return Boolean(
    models.find((m) => m.id === selectedModelId && m.tokenId === selectedTokenId) ??
      models.find((m) => m.id === selectedModelId) ??
      models[0],
  )
}

function pickDefaultModel(
  models: ModelDescriptor[],
  currentModelId: string,
  currentTokenId: string,
): { modelId: string; tokenId: string } {
  if (currentModelId && models.some((m) => m.id === currentModelId && m.tokenId === currentTokenId)) {
    return { modelId: currentModelId, tokenId: currentTokenId }
  }
  const preferred =
    models.find((m) => m.vendor === 'codex') ??
    models.find((m) => m.vendor === 'claude') ??
    models.find((m) => m.vendor === 'deepseek') ??
    models[0]
  return preferred ? { modelId: preferred.id, tokenId: preferred.tokenId } : { modelId: '', tokenId: '' }
}

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  ready: false,
  isDev: false,
  appName: '易拓·Work',
  version: '0.1.0',
  auth: { phase: 'idle' },
  tokens: [],
  models: [],
  pricing: null,
  helperModel: null,
  poolTopology: { isHeterogeneous: false, healthyModelCount: 0 },
  projects: [],
  threads: [],
  activeThreadId: null,
  snapshot: null,
  globalMemories: [],
  pets: [],
  skills: [],
  settings: { ...DEFAULT_SETTINGS },
  petSignal: null,

  selectedModelId: '',
  selectedTokenId: '',
  thinkingLevel: 'high',
  draft: '',
  pendingAttachments: [],
  selectedSkills: [],
  dismissedAutoSkillIds: [],

  streamingText: '',
  streamingThinking: '',
  activeTools: [],
  pendingApproval: null,
  lastRouteEvent: null,
  compactionState: emptyCompactionState(),
  compactNotice: null,
  workerNotice: null,
  costEstimate: null,
  refiningCost: false,
  errorBanner: null,

  rightTab: 'diff',
  rightOpen: false,
  sidebarOpen: true,
  settingsOpen: false,
  settingsInitialFocus: 'general',

  applyBootstrap(data) {
    const prevActiveId = get().activeThreadId
    const wasReady = get().ready
    const picked = pickDefaultModel(data.models, get().selectedModelId, get().selectedTokenId)
    const shouldAutoOpenRight =
      (!wasReady || data.activeThreadId !== prevActiveId) &&
      (data.activeSnapshot?.diffs.length ?? 0) > 0
    set({
      ready: true,
      isDev: data.isDev,
      appName: data.appName,
      version: data.version,
      auth: data.auth,
      tokens: data.tokens,
      models: data.models,
      pricing: data.pricing,
      helperModel: data.helperModel ?? null,
      poolTopology: data.poolTopology ?? { isHeterogeneous: false, healthyModelCount: data.models.length },
      projects: data.projects,
      threads: data.threads,
      activeThreadId: data.activeThreadId,
      snapshot: data.activeSnapshot,
      globalMemories: data.globalMemories,
      pets: Array.isArray(data.pets) ? data.pets : get().pets,
      skills: Array.isArray(data.skills) ? data.skills : get().skills,
      settings: { ...DEFAULT_SETTINGS, ...data.settings },
      selectedModelId: picked.modelId,
      selectedTokenId: picked.tokenId,
      ...(data.activeThreadId !== prevActiveId
        ? { pendingAttachments: [], selectedSkills: [], dismissedAutoSkillIds: [] }
        : {}),
      ...(shouldAutoOpenRight ? { rightOpen: true } : {}),
    })
  },

  async init() {
    for (const u of unsubscribers) u()
    unsubscribers = [
      window.yituoWork.onAuthChanged((auth) => {
        set({ auth })
        if (auth.phase === 'authenticated') {
          void window.yituoWork.bootstrap().then((data) => {
            get().applyBootstrap(data)
            void get().refreshCostEstimate(false)
          })
        }
      }),
      window.yituoWork.onWorkerEvent((env) => get().handleWorkerEvent(env)),
      window.yituoWork.onWorkerStatus((status) => {
        if (status.state === 'restarting') {
          set({ workerNotice: '工作内核重启中…' })
        } else if (status.state === 'recovered') {
          set({ workerNotice: '已从会话日志无损恢复' })
          const activeId = get().activeThreadId
          if (activeId) {
            void window.yituoWork.selectThread(activeId).then((snapshot) => set({ snapshot }))
          }
          setTimeout(() => {
            if (get().workerNotice === '已从会话日志无损恢复') set({ workerNotice: null })
          }, 3000)
        }
      }),
      window.yituoWork.onApprovalRequest((req) => set({ pendingApproval: req })),
      window.yituoWork.onGlobalMemoryChanged((items) => set({ globalMemories: items })),
    ]

    const data = await window.yituoWork.bootstrap()
    get().applyBootstrap(data)
    if (data.models.length > 0 && data.activeThreadId) {
      void get().refreshCostEstimate(false)
    }
  },

  async startAuth(entry) {
    set({ errorBanner: null })
    try {
      await window.yituoWork.startAuth(entry)
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : '无法发起授权' })
    }
  },

  async reopenAuth(entry) {
    await window.yituoWork.reopenAuth(entry)
  },

  async cancelAuth() {
    await window.yituoWork.cancelAuth()
  },

  async loginWithByok(input) {
    set({ errorBanner: null })
    const data = await window.yituoWork.loginWithByok(input)
    get().applyBootstrap(data)
    if (data.models.length > 0 && data.activeThreadId) {
      void get().refreshCostEstimate(false)
    }
  },

  async logout() {
    const data = await window.yituoWork.logout()
    get().applyBootstrap(data)
    set({ settingsOpen: false, costEstimate: null, pendingAttachments: [] })
  },

  async addManualToken(input) {
    const data = await window.yituoWork.addManualToken(input)
    get().applyBootstrap(data)
    void get().refreshCostEstimate(false)
  },

  async removeManualToken(tokenId) {
    const data = await window.yituoWork.removeManualToken(tokenId)
    get().applyBootstrap(data)
    void get().refreshCostEstimate(false)
  },

  async refreshModels() {
    const res = await window.yituoWork.refreshModels()
    const picked = pickDefaultModel(res.models, get().selectedModelId, get().selectedTokenId)
    set({
      tokens: res.tokens,
      models: res.models,
      pricing: res.pricing,
      helperModel: res.helperModel ?? null,
      poolTopology: res.poolTopology ?? get().poolTopology,
      selectedModelId: picked.modelId,
      selectedTokenId: picked.tokenId,
    })
    void get().refreshCostEstimate(false)
  },

  async addProject(dirPath) {
    const data = await window.yituoWork.addProject(dirPath)
    get().applyBootstrap(data)
  },

  async createThread(projectId) {
    const { thread, snapshot } = await window.yituoWork.createThread(projectId)
    set((s) => ({
      threads: [thread, ...s.threads.filter((t) => t.id !== thread.id)],
      activeThreadId: thread.id,
      snapshot,
      pendingAttachments: [],
      selectedSkills: [],
      dismissedAutoSkillIds: [],
      streamingText: '',
      streamingThinking: '',
      activeTools: [],
      lastRouteEvent: null,
      ...(s.rightTab === 'diff' ? { rightOpen: false } : {}),
    }))
    void get().refreshSkills()
    void get().refreshCostEstimate(false)
  },

  async selectThread(threadId) {
    const snapshot = await window.yituoWork.selectThread(threadId)
    set({
      activeThreadId: threadId,
      snapshot,
      pendingAttachments: [],
      selectedSkills: [],
      dismissedAutoSkillIds: [],
      streamingText: '',
      streamingThinking: '',
      activeTools: [],
      pendingApproval: null,
      lastRouteEvent: null,
      ...(snapshot.diffs.length > 0 ? { rightOpen: true } : {}),
    })
    void get().refreshSkills()
    void get().refreshCostEstimate(false)
  },

  async deleteThread(threadId) {
    const data = await window.yituoWork.deleteThread(threadId)
    get().applyBootstrap(data)
  },

  setDraft(text) {
    set((s) => ({
      draft: text,
      ...(text.trim() === '' && s.dismissedAutoSkillIds.length > 0 ? { dismissedAutoSkillIds: [] } : {}),
    }))
  },

  appendDraftQuote(text) {
    set((s) => ({
      draft: s.draft ? `${s.draft}\n${text}` : text,
    }))
  },

  async addAttachmentsFromPicker() {
    const activeId = get().activeThreadId
    if (!activeId) return
    set({ errorBanner: null })
    try {
      const added = await window.yituoWork.pickAttachments(activeId)
      if (get().activeThreadId !== activeId || added.length === 0) return
      set((s) => ({ pendingAttachments: mergePendingAttachments(s.pendingAttachments, added) }))
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : '添加附件失败' })
    }
  },

  async addAttachmentsFromPaths(paths) {
    const activeId = get().activeThreadId
    if (!activeId || paths.length === 0) return
    set({ errorBanner: null })
    try {
      const added = await window.yituoWork.ingestAttachmentPaths(activeId, paths)
      if (get().activeThreadId !== activeId || added.length === 0) return
      set((s) => ({ pendingAttachments: mergePendingAttachments(s.pendingAttachments, added) }))
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : '添加附件失败' })
    }
  },

  async addAttachmentFromBuffer(input) {
    const activeId = get().activeThreadId
    if (!activeId) return
    set({ errorBanner: null })
    try {
      const added = await window.yituoWork.ingestAttachmentBuffer(activeId, input)
      if (get().activeThreadId !== activeId) return
      set((s) => ({ pendingAttachments: mergePendingAttachments(s.pendingAttachments, [added]) }))
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : '添加附件失败' })
    }
  },

  removePendingAttachment(id) {
    set((s) => ({ pendingAttachments: s.pendingAttachments.filter((a) => a.id !== id) }))
  },

  clearPendingAttachments() {
    set({ pendingAttachments: [] })
  },

  attachSkill(skill, triggerMode = 'slash', matchedKeyword) {
    if (!skill.enabled || skill.kind === 'action') return
    set((s) => {
      const rest = s.selectedSkills.filter((item) => item.id !== skill.id)
      return {
        selectedSkills: [...rest, toSkillInvocationRef(skill, triggerMode, matchedKeyword)],
        dismissedAutoSkillIds: s.dismissedAutoSkillIds.filter((id) => id !== skill.id),
      }
    })
    void get().refreshCostEstimate(false)
  },

  removeSelectedSkill(skillId) {
    set((s) => ({
      selectedSkills: s.selectedSkills.filter((item) => item.id !== skillId),
    }))
    void get().refreshCostEstimate(false)
  },

  dismissAutoSkill(skillId) {
    set((s) => ({
      dismissedAutoSkillIds: s.dismissedAutoSkillIds.includes(skillId)
        ? s.dismissedAutoSkillIds
        : [...s.dismissedAutoSkillIds, skillId],
    }))
    void get().refreshCostEstimate(false)
  },

  async toggleSkillEnabled(skillId) {
    const prevDisabled = get().settings.disabledSkillIds ?? []
    const isDisabled = prevDisabled.includes(skillId)
    const nextDisabled = isDisabled
      ? prevDisabled.filter((id) => id !== skillId)
      : [...prevDisabled, skillId]
    await get().updateSettings({ disabledSkillIds: nextDisabled })
    if (!isDisabled) {
      set((s) => ({
        selectedSkills: s.selectedSkills.filter((item) => item.id !== skillId),
      }))
    }
    await get().refreshSkills()
    void get().refreshCostEstimate(false)
  },

  async refreshSkills() {
    const activeId = get().activeThreadId ?? undefined
    try {
      const skills = await window.yituoWork.listSkills(activeId)
      set({ skills })
    } catch {
      // 忽略偶发刷新失败
    }
  },

  async executeActionCommand(command) {
    const slug = command.trim().replace(/^\/+/, '').toLowerCase()
    if (slug === 'compact') {
      await get().compactThread()
      return
    }
    if (slug === 'clear') {
      const { threads, projects, activeThreadId } = get()
      const currentThread = threads.find((t) => t.id === activeThreadId)
      const projectId = currentThread?.projectId ?? projects[0]?.id
      if (projectId) {
        await get().createThread(projectId)
      }
      return
    }
    if (slug === 'memory') {
      get().setRightTab('memory')
    }
  },

  async selectModel(modelId, tokenId) {
    const activeId = get().activeThreadId
    set({ selectedModelId: modelId, selectedTokenId: tokenId })
    if (get().settings.routingMode !== 'manual') {
      await get().updateSettings({ routingMode: 'manual' })
    }
    if (activeId) {
      try {
        await window.yituoWork.switchModel({
          threadId: activeId,
          modelId,
          tokenId,
          thinkingLevel: get().thinkingLevel,
        })
        const snapshot = await window.yituoWork.selectThread(activeId)
        set({ snapshot, petSignal: nextPetSignal('wave') })
      } catch (err) {
        set({ errorBanner: err instanceof Error ? err.message : '切换模型失败' })
      }
      void get().refreshCostEstimate(false)
    }
  },

  async setRoutingMode(mode) {
    await get().updateSettings({ routingMode: mode })
  },

  async setPreferredBrain(modelId, tokenId) {
    await get().updateSettings({
      preferredBrainModelId: modelId,
      preferredBrainTokenId: tokenId,
    })
  },

  setThinkingLevel(level) {
    set({ thinkingLevel: level })
  },

  async sendPrompt() {
    const {
      activeThreadId,
      draft,
      pendingAttachments,
      skills,
      selectedSkills,
      dismissedAutoSkillIds,
      selectedModelId,
      selectedTokenId,
      thinkingLevel,
      snapshot,
    } = get()
    const rawTrimmed = draft.trim()
    const attachments = pendingAttachments
    if (!activeThreadId || snapshot?.isRunning) return

    // 支持直接输入 /compact、/clear、/memory 等工作台动作命令回车触发
    const leadingSlash = rawTrimmed ? parseLeadingSlashCommand(rawTrimmed, skills) : null
    if (leadingSlash && leadingSlash.matched.kind === 'action') {
      set({ draft: '' })
      await get().executeActionCommand(leadingSlash.matched.command)
      return
    }

    let textToSend = rawTrimmed
    const manualList = [...selectedSkills]
    if (leadingSlash && leadingSlash.matched.kind !== 'action') {
      if (!manualList.some((s) => s.id === leadingSlash.matched.id)) {
        manualList.push(toSkillInvocationRef(leadingSlash.matched, 'slash'))
      }
      textToSend = leadingSlash.restText
    }

    const invokedSkills = resolveEffectiveInvokedSkills(
      textToSend,
      skills,
      manualList,
      dismissedAutoSkillIds,
    )

    if (!textToSend && attachments.length === 0 && invokedSkills.length === 0) return
    if (!activeModelExists(get().models, selectedModelId, selectedTokenId)) return

    set({
      draft: '',
      pendingAttachments: [],
      selectedSkills: [],
      dismissedAutoSkillIds: [],
      errorBanner: null,
      streamingText: '',
      streamingThinking: '',
      activeTools: [],
      lastRouteEvent: null,
    })
    try {
      await window.yituoWork.sendPrompt({
        threadId: activeThreadId,
        text: textToSend || (invokedSkills.length > 0 ? `请按 /${invokedSkills[0]!.command} 执行。` : ''),
        attachments: attachments.length > 0 ? attachments : undefined,
        invokedSkills: invokedSkills.length > 0 ? invokedSkills : undefined,
        modelId: selectedModelId,
        tokenId: selectedTokenId,
        thinkingLevel,
        routingMode: get().settings.routingMode,
      })
      const data = await window.yituoWork.bootstrap()
      set({ threads: data.threads })
    } catch (err) {
      set({
        errorBanner: err instanceof Error ? err.message : '发送失败',
        draft: rawTrimmed,
        pendingAttachments: attachments,
        selectedSkills: manualList,
      })
    }
  },

  async continueThread() {
    const { activeThreadId, selectedModelId, selectedTokenId, thinkingLevel } = get()
    if (!activeThreadId) return
    set({ errorBanner: null, streamingText: '', streamingThinking: '', activeTools: [] })
    try {
      await window.yituoWork.continueThread({
        threadId: activeThreadId,
        modelId: selectedModelId,
        tokenId: selectedTokenId,
        thinkingLevel,
      })
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : '续跑失败' })
    }
  },

  async abortThread() {
    const activeId = get().activeThreadId
    if (!activeId) return
    await window.yituoWork.abortThread(activeId)
  },

  async compactThread() {
    const activeId = get().activeThreadId
    if (!activeId) return

    const showCompactNotice = (kind: CompactNotice['kind'], text: string): void => {
      compactNoticeCounter += 1
      const seq = compactNoticeCounter
      if (compactNoticeTimer) clearTimeout(compactNoticeTimer)
      set({ compactNotice: { kind, text, seq } })
      compactNoticeTimer = setTimeout(() => {
        if (get().compactNotice?.seq === seq) {
          set({ compactNotice: null })
        }
      }, 2800)
    }

    if (get().snapshot?.isRunning) {
      showCompactNotice('warn', '任务生成中，请稍候再压缩')
      return
    }
    if (get().compactionState.active && get().compactionState.threadId === activeId) {
      return
    }

    const startedAt = performance.now()
    set({
      compactNotice: null,
      compactionState: {
        active: true,
        threadId: activeId,
        stage: 'scanning',
        message: '正在扫描上下文切点',
      },
    })

    try {
      const res = await window.yituoWork.compactThread(activeId)
      const elapsed = performance.now() - startedAt
      if (res.status === 'compacted' && !prefersReducedMotion() && elapsed < MIN_COMPACT_DWELL_MS) {
        await new Promise((r) => setTimeout(r, Math.round(MIN_COMPACT_DWELL_MS - elapsed)))
      }

      const stillOnThread = get().activeThreadId === activeId
      set({
        compactionState: emptyCompactionState(),
        ...(stillOnThread ? { snapshot: res.snapshot } : {}),
        ...(res.status === 'compacted' ? { petSignal: nextPetSignal('jump') } : {}),
      })

      if (res.status === 'compacted') {
        const before = res.tokensBefore ?? 0
        const after = res.tokensAfter
        if (before > 0 && typeof after === 'number' && after < before) {
          const savedPct = Math.max(1, Math.round(((before - after) / before) * 100))
          showCompactNotice('success', `已压缩 · 省 ${savedPct}%`)
        } else {
          showCompactNotice('success', '已完成压缩')
        }
        void get().refreshCostEstimate(false)
      } else if (res.status === 'noop') {
        showCompactNotice('info', res.reason || '当前上下文较短，暂无需压缩')
      } else if (res.status === 'cancelled') {
        showCompactNotice('info', '已取消压缩')
      } else if (res.status === 'blocked') {
        showCompactNotice('warn', res.reason || '任务生成中，暂不可压缩')
      }
    } catch (err) {
      set({ compactionState: emptyCompactionState() })
      showCompactNotice('warn', err instanceof Error ? err.message : '压缩失败')
    }
  },

  async abortCompact() {
    const activeId = get().compactionState.threadId ?? get().activeThreadId
    if (!activeId) return
    await window.yituoWork.abortCompact(activeId)
  },

  async refreshCostEstimate(useCheapModel = false) {
    const {
      activeThreadId,
      draft,
      pendingAttachments,
      skills,
      selectedSkills,
      dismissedAutoSkillIds,
      selectedModelId,
      selectedTokenId,
    } = get()
    if (!activeThreadId || !selectedModelId) return
    const effectiveSkills = resolveEffectiveInvokedSkills(
      draft,
      skills,
      selectedSkills,
      dismissedAutoSkillIds,
    )
    if (useCheapModel) set({ refiningCost: true })
    try {
      const est = await window.yituoWork.estimateTurnCost({
        threadId: activeThreadId,
        draftText: draft,
        attachments: pendingAttachments.length > 0 ? pendingAttachments : undefined,
        invokedSkillIds: effectiveSkills.map((s) => s.id),
        modelId: selectedModelId,
        tokenId: selectedTokenId,
        useCheapModel,
      })
      set({ costEstimate: est })
    } catch {
      // 忽略静默预估错误
    } finally {
      if (useCheapModel) set({ refiningCost: false })
    }
  },

  async resolveApproval(decision) {
    const req = get().pendingApproval
    if (!req) return
    set({ pendingApproval: null })
    await window.yituoWork.resolveApproval(req.threadId, req.request.toolCallId, decision)
  },

  async updateWorkingMemory(memory) {
    const activeId = get().activeThreadId
    if (!activeId) return
    const saved = await window.yituoWork.updateWorkingMemory(activeId, memory)
    set((s) => (s.snapshot ? { snapshot: { ...s.snapshot, workingMemory: saved } } : {}))
  },

  async addGlobalMemory(scope, content) {
    const trimmed = content.trim()
    if (!trimmed) return
    const activeThread = get().threads.find((t) => t.id === get().activeThreadId)
    const project = get().projects.find((p) => p.id === activeThread?.projectId)
    const items = await window.yituoWork.addGlobalMemory({
      scope,
      projectPath: scope === 'project' ? project?.path : undefined,
      content: trimmed,
    })
    set({ globalMemories: items })
  },

  async updateGlobalMemory(id, content) {
    const items = await window.yituoWork.updateGlobalMemory(id, content)
    set({ globalMemories: items })
  },

  async approveGlobalMemory(id) {
    const items = await window.yituoWork.approveGlobalMemory(id)
    set({ globalMemories: items })
  },

  async deleteGlobalMemory(id) {
    const items = await window.yituoWork.deleteGlobalMemory(id)
    set({ globalMemories: items })
  },

  async updateSettings(partial) {
    const prevPetId = get().settings.petId
    const next = await window.yituoWork.updateSettings(partial)
    const merged = { ...DEFAULT_SETTINGS, ...next }
    set({
      settings: merged,
      ...(partial.petId !== undefined && partial.petId !== prevPetId
        ? { petSignal: nextPetSignal('wave') }
        : {}),
    })
    if (
      partial.helperModelId !== undefined ||
      partial.preferredBrainModelId !== undefined ||
      partial.preferredBrainTokenId !== undefined
    ) {
      await get().refreshModels()
    }
  },

  async refreshPets() {
    const pets = await window.yituoWork.listPets()
    set({ pets })
  },

  async pickAvatar() {
    const next = await window.yituoWork.pickAvatar()
    set({ settings: { ...DEFAULT_SETTINGS, ...next } })
  },

  async clearAvatar() {
    const next = await window.yituoWork.clearAvatar()
    set({ settings: { ...DEFAULT_SETTINGS, ...next } })
  },

  async importPet() {
    const res = await window.yituoWork.importPet()
    set({ pets: res.pets })
    if (res.importedId) {
      await get().updateSettings({ petId: res.importedId, petEnabled: true })
    }
    return res
  },

  setRightTab(tab) {
    set({ rightTab: tab, rightOpen: true })
  },

  toggleRightOpen() {
    set((s) => ({ rightOpen: !s.rightOpen }))
  },

  toggleRightTab(tab) {
    set((s) =>
      s.rightOpen && s.rightTab === tab
        ? { rightOpen: false }
        : { rightOpen: true, rightTab: tab },
    )
  },

  toggleSidebarOpen() {
    set((s) => ({ sidebarOpen: !s.sidebarOpen }))
  },

  openSettings(focus = 'general') {
    set({ settingsOpen: true, settingsInitialFocus: focus })
  },

  closeSettings() {
    set({ settingsOpen: false })
  },

  dismissError() {
    set({ errorBanner: null })
  },

  handleWorkerEvent(env) {
    if (env.threadId !== get().activeThreadId) return
    const evt = env.event

    if (evt.type === 'agent_start') {
      set((s) => ({
        streamingText: '',
        streamingThinking: '',
        activeTools: [],
        snapshot: s.snapshot ? { ...s.snapshot, isRunning: true } : null,
      }))
      return
    }

    if (evt.type === 'message_delta') {
      if (evt.kind === 'text') {
        set((s) => ({ streamingText: s.streamingText + evt.delta }))
      } else {
        set((s) => ({ streamingThinking: s.streamingThinking + evt.delta }))
      }
      return
    }

    if (evt.type === 'message_end') {
      const msg = evt.message
      set((s) => {
        if (!s.snapshot) return {}
        const nextEntries = [
          ...s.snapshot.entries,
          {
            id: `live_${Date.now()}_${s.snapshot.entries.length}`,
            type: 'message' as const,
            timestamp: new Date().toISOString(),
            message: msg,
          },
        ]
        return {
          streamingText: msg.role === 'assistant' ? '' : s.streamingText,
          streamingThinking: msg.role === 'assistant' ? '' : s.streamingThinking,
          snapshot: { ...s.snapshot, entries: nextEntries },
        }
      })
      return
    }

    if (evt.type === 'tool_execution_start') {
      set((s) => ({
        activeTools: [
          ...s.activeTools,
          {
            toolCallId: evt.toolCallId,
            toolName: evt.toolName,
            args: evt.args,
            chunks: '',
            done: false,
            isError: false,
          },
        ],
      }))
      return
    }

    if (evt.type === 'tool_execution_update') {
      set((s) => ({
        activeTools: s.activeTools.map((t) =>
          t.toolCallId === evt.toolCallId ? { ...t, chunks: (t.chunks + evt.chunk).slice(-6000) } : t,
        ),
      }))
      return
    }

    if (evt.type === 'tool_execution_end') {
      set((s) => {
        const nextTools = s.activeTools.map((t) =>
          t.toolCallId === evt.toolCallId
            ? { ...t, done: true, isError: evt.isError, durationMs: evt.durationMs, details: evt.details }
            : t,
        )
        const hadDiffs = (s.snapshot?.diffs.length ?? 0) > 0
        let nextSnapshot = s.snapshot
        if (nextSnapshot && env.diff) {
          const rest = nextSnapshot.diffs.filter((d) => d.path !== env.diff!.path)
          nextSnapshot = { ...nextSnapshot, diffs: [env.diff, ...rest] }
        }
        const shouldAutoOpenRight = Boolean(env.diff && !hadDiffs)
        return {
          activeTools: nextTools,
          snapshot: nextSnapshot,
          ...(shouldAutoOpenRight ? { rightOpen: true, rightTab: 'diff' as const } : {}),
        }
      })
      return
    }

    if (evt.type === 'working_memory_updated') {
      set((s) =>
        s.snapshot ? { snapshot: { ...s.snapshot, workingMemory: evt.memory } } : {},
      )
      return
    }

    if (evt.type === 'route_decision') {
      const { type: _t, ...payload } = evt
      set({ lastRouteEvent: payload })
      return
    }

    if (evt.type === 'compaction_progress') {
      set((s) => {
        if (evt.stage === 'scanning' || evt.stage === 'summarizing' || evt.stage === 'writing') {
          return {
            compactionState: {
              active: true,
              threadId: env.threadId,
              stage: evt.stage,
              tokensBefore: evt.tokensBefore ?? s.compactionState.tokensBefore,
              tokensAfter: evt.tokensAfter ?? s.compactionState.tokensAfter,
              summarizedCount: evt.summarizedCount ?? s.compactionState.summarizedCount,
              keptCount: evt.keptCount ?? s.compactionState.keptCount,
              previewText: evt.previewText ?? s.compactionState.previewText,
              modelId: evt.modelId ?? s.compactionState.modelId,
              message: evt.message ?? s.compactionState.message,
            },
          }
        }
        return {}
      })
      return
    }

    if (evt.type === 'error') {
      set({ errorBanner: evt.message })
      return
    }

    if (evt.type === 'agent_end') {
      const completedCleanly = evt.stopReason !== 'error' && evt.stopReason !== 'aborted'
      set((s) => ({
        streamingText: '',
        streamingThinking: '',
        activeTools: [],
        snapshot: s.snapshot ? { ...s.snapshot, isRunning: false } : null,
        ...(completedCleanly ? { petSignal: nextPetSignal('jump') } : {}),
      }))
      // 刷新一次权威树状快照和成本预估
      const activeId = get().activeThreadId
      const prevHadDiffs = (get().snapshot?.diffs.length ?? 0) > 0
      if (activeId) {
        void window.yituoWork.selectThread(activeId).then((snapshot) => {
          set({
            snapshot,
            ...(!prevHadDiffs && snapshot.diffs.length > 0
              ? { rightOpen: true, rightTab: 'diff' as const }
              : {}),
          })
          void get().refreshCostEstimate(false)
        })
      }
    }
  },
}))
