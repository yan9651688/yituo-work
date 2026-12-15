/**
 * 普通应用状态持久化（工作区目录、会话索引、用户偏好设置）
 * 严格不包含任何 API 密钥或 device_code。
 */

import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RecoveredIndex } from './session-index'
import type { AppSettings, ProjectInfo, ThreadSummary } from '../shared/types'

interface PersistedState {
  version: 1
  projects: ProjectInfo[]
  threads: ThreadSummary[]
  activeThreadId: string | null
  settings: AppSettings
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'system',
  approvalMode: 'ask-write-and-bash',
  globalMemoryMode: 'confirm',
  helperModelId: '',
  helperTokenId: '',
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

function normalizeSettings(base: AppSettings, partial?: Partial<AppSettings>): AppSettings {
  const merged: Record<string, unknown> = { ...base }
  if (partial && typeof partial === 'object') {
    for (const [key, value] of Object.entries(partial)) {
      if (value !== undefined) {
        merged[key] = value
      }
    }
  }
  const petSize = merged.petSize
  const helperModelId = typeof merged.helperModelId === 'string' ? merged.helperModelId.trim() : ''
  const keepHelper = partial?.helperTokenId !== undefined || helperModelId === base.helperModelId
  const preferredBrainModelId = typeof merged.preferredBrainModelId === 'string' ? merged.preferredBrainModelId.trim() : ''
  const keepBrain = partial?.preferredBrainTokenId !== undefined || preferredBrainModelId === base.preferredBrainModelId
  return {
    theme: merged.theme === 'light' || merged.theme === 'dark' || merged.theme === 'system'
      ? merged.theme
      : DEFAULT_SETTINGS.theme,
    approvalMode:
      merged.approvalMode === 'ask-write-and-bash' ||
      merged.approvalMode === 'auto-workspace-write' ||
      merged.approvalMode === 'auto-all'
        ? merged.approvalMode
        : DEFAULT_SETTINGS.approvalMode,
    globalMemoryMode:
      merged.globalMemoryMode === 'auto' || merged.globalMemoryMode === 'confirm' || merged.globalMemoryMode === 'off'
        ? merged.globalMemoryMode
        : DEFAULT_SETTINGS.globalMemoryMode,
    helperModelId,
    helperTokenId: helperModelId && keepHelper && typeof merged.helperTokenId === 'string' ? merged.helperTokenId.trim() : '',
    showColdCacheEstimate:
      typeof merged.showColdCacheEstimate === 'boolean'
        ? merged.showColdCacheEstimate
        : DEFAULT_SETTINGS.showColdCacheEstimate,
    petEnabled: typeof merged.petEnabled === 'boolean' ? merged.petEnabled : DEFAULT_SETTINGS.petEnabled,
    petId: typeof merged.petId === 'string' && merged.petId.trim() ? merged.petId.trim() : DEFAULT_SETTINGS.petId,
    petSize: petSize === 'sm' || petSize === 'md' || petSize === 'lg' ? petSize : DEFAULT_SETTINGS.petSize,
    userAvatarDataUrl: typeof merged.userAvatarDataUrl === 'string' ? merged.userAvatarDataUrl : DEFAULT_SETTINGS.userAvatarDataUrl,
    userDisplayName: typeof merged.userDisplayName === 'string' ? merged.userDisplayName.trim().slice(0, 64) : DEFAULT_SETTINGS.userDisplayName,
    disabledSkillIds: Array.isArray(merged.disabledSkillIds)
      ? [...new Set(merged.disabledSkillIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
      : DEFAULT_SETTINGS.disabledSkillIds,
    routingMode:
      merged.routingMode === 'manual' || merged.routingMode === 'auto' || merged.routingMode === 'brain-collab'
        ? merged.routingMode
        : DEFAULT_SETTINGS.routingMode,
    preferredBrainModelId,
    preferredBrainTokenId: preferredBrainModelId && keepBrain && typeof merged.preferredBrainTokenId === 'string'
      ? merged.preferredBrainTokenId.trim() : '',
  }
}

function readIndex(filePath: string): PersistedState | undefined {
  const raw = readFileSync(filePath, 'utf8')
  let value: Partial<PersistedState>
  try {
    value = JSON.parse(raw)
  } catch {
    return
  }
  if (value?.version !== 1 || !Array.isArray(value.projects) || !Array.isArray(value.threads)) return
  if (!value.projects.every(p => p && typeof p.id === 'string' && typeof p.name === 'string' && typeof p.path === 'string')) return
  if (!value.threads.every(t => t && typeof t.id === 'string' && typeof t.projectId === 'string' &&
      typeof t.sessionPath === 'string' && typeof t.title === 'string' && typeof t.updatedAt === 'string' &&
      (t.archivedAt === undefined || typeof t.archivedAt === 'string'))) return
  if (new Set(value.threads.map(t => t.id)).size !== value.threads.length) return
  return {
    version: 1,
    projects: value.projects,
    threads: value.threads,
    activeThreadId: typeof value.activeThreadId === 'string' ? value.activeThreadId : null,
    settings: normalizeSettings(DEFAULT_SETTINGS, value.settings),
  }
}

export class AppStateStore {
  private readonly filePath: string
  private data: PersistedState
  readonly needsRecovery: boolean
  recoveryNotice?: string

  constructor(userDataDir: string) {
    mkdirSync(userDataDir, { recursive: true })
    this.filePath = join(userDataDir, 'workbench-state.json')
    const present = existsSync(this.filePath)
    const saved = present ? readIndex(this.filePath) : undefined
    const sessions = join(userDataDir, 'sessions')
    this.needsRecovery = !saved && (present || existsSync(join(userDataDir, 'global-memory.json')) ||
      (existsSync(sessions) && lstatSync(sessions).isDirectory() && readdirSync(sessions).some(f => f.endsWith('.jsonl'))))
    if (present && !saved) {
      const backup = join(userDataDir, 'workbench-state.damaged-' + randomUUID() + '.json')
      copyFileSync(this.filePath, backup, constants.COPYFILE_EXCL)
    }
    this.data = saved ?? {
      version: 1,
      projects: [],
      threads: [],
      activeThreadId: null,
      settings: { ...DEFAULT_SETTINGS, ...(this.needsRecovery && { globalMemoryMode: 'off' }) },
    }
  }

  recover(index: RecoveredIndex): void {
    if (!this.needsRecovery || this.recoveryNotice) return
    this.save({ ...this.data, projects: index.projects, threads: index.threads })
    this.recoveryNotice = index.skipped
      ? '部分会话无法读取，原文件已保留。记忆已暂停'
      : index.threads.length ? '会话已找回，请查看归档。记忆已暂停' : '会话索引已重建，记忆已暂停'
  }

  get projects(): ProjectInfo[] {
    return this.data.projects
  }

  get threads(): ThreadSummary[] {
    return this.data.threads.filter(t => !t.archivedAt)
  }

  get archivedThreads(): ThreadSummary[] {
    return this.data.threads.filter(t => t.archivedAt)
      .sort((a, b) => b.archivedAt!.localeCompare(a.archivedAt!))
  }

  get activeThreadId(): string | null {
    return this.threads.find(t => t.id === this.data.activeThreadId)?.id ?? this.threads[0]?.id ?? null
  }

  get settings(): AppSettings {
    return this.data.settings
  }

  upsertProject(project: ProjectInfo): void {
    if (this.data.projects.some(p => p.path === project.path)) return
    this.save({ ...this.data, projects: [project, ...this.data.projects] })
  }

  upsertThread(thread: ThreadSummary): void {
    const threads = [thread, ...this.data.threads.filter(t => t.id !== thread.id)]
    threads.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    this.save({ ...this.data, threads })
  }

  setThreadArchived(threadId: string, archived: boolean): void {
    const thread = this.data.threads.find(t => t.id === threadId)
    if (!thread || Boolean(thread.archivedAt) === archived) return
    const updated = { ...thread }
    if (archived) updated.archivedAt = new Date().toISOString()
    else delete updated.archivedAt
    const threads = this.data.threads.map(t => t === thread ? updated : t)
    let activeThreadId = this.activeThreadId
    if (!archived) activeThreadId = threadId
    else if (activeThreadId === threadId) {
      const available = threads.filter(t => !t.archivedAt)
      activeThreadId = available.find(t => t.projectId === thread.projectId)?.id ?? available[0]?.id ?? null
    }
    this.save({ ...this.data, threads, activeThreadId })
  }

  deleteThread(threadId: string): void {
    const threads = this.data.threads.filter(t => t.id !== threadId || !t.archivedAt)
    this.save({ ...this.data, threads })
  }

  setActiveThread(threadId: string | null): void {
    if (threadId !== this.data.activeThreadId) this.save({ ...this.data, activeThreadId: threadId })
  }

  updateSettings(partial: Partial<AppSettings>): AppSettings {
    this.save({ ...this.data, settings: normalizeSettings(this.data.settings, partial) })
    return this.data.settings
  }

  private save(data: PersistedState): void {
    const tmp = `${this.filePath}.tmp`
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.filePath)
    this.data = data
  }
}

export async function trashArchivedThread(
  home: string, thread: ThreadSummary, trashItem: (path: string) => Promise<void>,
): Promise<void> {
  if (!thread.archivedAt) throw new Error('请先归档会话')
  const id = thread.id
  const sessions = join(home, 'sessions')
  const record = id + '.jsonl'
  if (!/^th_[a-zA-Z0-9_-]{1,60}$/.test(id) || resolve(thread.sessionPath) !== resolve(sessions, record)) {
    throw new Error('会话路径异常')
  }
  const entries = [
    [sessions, record, record],
    [join(home, 'attachments'), id, 'attachments'],
    [join(home, 'artifacts'), id, 'artifacts'],
  ] as const
  const dir = mkdtempSync(join(home, 'Work-' + id + '-'))
  const moved: [string, string][] = []
  try {
    for (const [root, name, target] of entries) {
      const path = join(root, name)
      if (!existsSync(path)) continue
      if (lstatSync(root).isSymbolicLink() || lstatSync(path).isSymbolicLink()) throw new Error('会话路径异常')
      const dest = join(dir, target)
      renameSync(path, dest)
      moved.push([dest, path])
    }
    await trashItem(dir)
  } catch (error) {
    for (const [dest, original] of moved.reverse()) renameSync(dest, original)
    rmdirSync(dir)
    throw error
  }
}
