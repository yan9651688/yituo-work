/**
 * 普通应用状态持久化（工作区目录、会话索引、用户偏好设置）
 * 严格不包含任何 API 密钥或 device_code。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
      merged.globalMemoryMode === 'auto' || merged.globalMemoryMode === 'confirm'
        ? merged.globalMemoryMode
        : DEFAULT_SETTINGS.globalMemoryMode,
    helperModelId: typeof merged.helperModelId === 'string' ? merged.helperModelId : DEFAULT_SETTINGS.helperModelId,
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
    preferredBrainModelId:
      typeof merged.preferredBrainModelId === 'string'
        ? merged.preferredBrainModelId.trim()
        : DEFAULT_SETTINGS.preferredBrainModelId,
    preferredBrainTokenId:
      typeof merged.preferredBrainTokenId === 'string'
        ? merged.preferredBrainTokenId.trim()
        : DEFAULT_SETTINGS.preferredBrainTokenId,
  }
}

export class AppStateStore {
  private readonly filePath: string
  private data: PersistedState

  constructor(userDataDir: string) {
    mkdirSync(userDataDir, { recursive: true })
    this.filePath = join(userDataDir, 'workbench-state.json')
    this.data = {
      version: 1,
      projects: [],
      threads: [],
      activeThreadId: null,
      settings: { ...DEFAULT_SETTINGS },
    }
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedState>
        if (Array.isArray(parsed.projects)) this.data.projects = parsed.projects
        if (Array.isArray(parsed.threads)) this.data.threads = parsed.threads
        if (typeof parsed.activeThreadId === 'string' || parsed.activeThreadId === null) {
          this.data.activeThreadId = parsed.activeThreadId
        }
        if (parsed.settings && typeof parsed.settings === 'object') {
          this.data.settings = normalizeSettings(DEFAULT_SETTINGS, parsed.settings)
        }
      } catch {
        // 损坏时回退默认状态
      }
    }
  }

  get projects(): ProjectInfo[] {
    return this.data.projects
  }

  get threads(): ThreadSummary[] {
    return this.data.threads
  }

  get activeThreadId(): string | null {
    return this.data.activeThreadId
  }

  get settings(): AppSettings {
    return this.data.settings
  }

  upsertProject(project: ProjectInfo): void {
    const existing = this.data.projects.find((p) => p.path === project.path)
    if (!existing) {
      this.data.projects.unshift(project)
      this.save()
    }
  }

  upsertThread(thread: ThreadSummary): void {
    const idx = this.data.threads.findIndex((t) => t.id === thread.id)
    if (idx >= 0) {
      this.data.threads[idx] = thread
    } else {
      this.data.threads.unshift(thread)
    }
    this.data.threads.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    this.save()
  }

  deleteThread(threadId: string): void {
    this.data.threads = this.data.threads.filter((t) => t.id !== threadId)
    if (this.data.activeThreadId === threadId) {
      this.data.activeThreadId = this.data.threads[0]?.id ?? null
    }
    this.save()
  }

  setActiveThread(threadId: string | null): void {
    this.data.activeThreadId = threadId
    this.save()
  }

  updateSettings(partial: Partial<AppSettings>): AppSettings {
    this.data.settings = normalizeSettings(this.data.settings, partial)
    this.save()
    return this.data.settings
  }

  private save(): void {
    const tmp = `${this.filePath}.tmp`
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8')
    renameSync(tmp, this.filePath)
  }
}
