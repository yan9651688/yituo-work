import type {
  AgentEvent,
  AttachmentKind,
  AttachmentRef,
  CanonicalMessage,
  CompactionProgressPayload,
  DeviceAuthState,
  GlobalMemoryItem,
  GlobalMemoryMode,
  ModelDescriptor,
  ModelPoolTopology,
  PricingCatalog,
  RouteDecision,
  RouteEventPayload,
  RoutingMode,
  SkillDescriptor,
  SkillInvocationRef,
  ThinkingLevel,
  ToolApprovalDecision,
  ToolApprovalMode,
  ToolApprovalRequest,
  TurnCostEstimate,
  Vendor,
  WorkingMemory,
} from '@yituo-work/core'

export type {
  AttachmentKind,
  AttachmentRef,
  CompactionProgressPayload,
  ModelPoolTopology,
  RouteDecision,
  RouteEventPayload,
  RoutingMode,
  SkillDescriptor,
  SkillInvocationRef,
}

export type ThemePreference = 'system' | 'light' | 'dark'

export type PetSize = 'sm' | 'md' | 'lg'

export interface PetItem {
  id: string
  displayName: string
  description: string
  spriteVersion: 1 | 2
  spriteUrl: string
  source: 'builtin' | 'custom'
}

export interface PublicTokenInfo {
  id: string
  label: string
  group: string
  source: 'device-auth' | 'manual'
  /** 脱敏展示，如 sk-abcd...89ef */
  maskedKey: string
  modelCount: number
  status: 'ok' | 'error'
  errorMessage?: string
}

export interface ProjectInfo {
  id: string
  name: string
  path: string
  createdAt: string
}

export interface ThreadSummary {
  id: string
  projectId: string
  title: string
  sessionPath: string
  updatedAt: string
  lastModelId?: string
  lastVendor?: Vendor
  lastTokenLabel?: string
  messageCount: number
}

export interface FileDiffItem {
  path: string
  patch: string
  additions: number
  deletions: number
  firstChangedLine: number
  updatedAt: string
}

export interface ThreadSnapshot {
  thread: ThreadSummary
  entries: Array<
    | { id: string; type: 'message'; timestamp: string; message: CanonicalMessage }
    | {
        id: string
        type: 'model_change'
        timestamp: string
        vendor: Vendor
        modelId: string
        tokenId: string
        tokenLabel: string
      }
    | {
        id: string
        type: 'compaction'
        timestamp: string
        firstKeptEntryId: string
        tokensBefore: number
        tokensAfter?: number
        summarizedCount?: number
        summarySource?: 'llm' | 'deterministic'
        summaryModel?: string
        readFiles: string[]
        modifiedFiles: string[]
        summary: string
      }
  >
  workingMemory: WorkingMemory
  diffs: FileDiffItem[]
  isRunning: boolean
}

export interface CompactThreadResult {
  status: 'compacted' | 'noop' | 'cancelled' | 'busy' | 'blocked'
  reason?: string
  snapshot: ThreadSnapshot
  tokensBefore?: number
  tokensAfter?: number
  summarizedCount?: number
  summarySource?: 'llm' | 'deterministic'
}

export interface AppSettings {
  theme: ThemePreference
  approvalMode: ToolApprovalMode
  globalMemoryMode: GlobalMemoryMode
  /** 自动优先匹配 deepseek-v4.1-flash；为空字符串表示自动选择最便宜模型 */
  helperModelId: string
  showColdCacheEstimate: boolean
  petEnabled: boolean
  petId: string
  petSize: PetSize
  userAvatarDataUrl: string
  userDisplayName: string
  /** 用户在设置中手动停用的插件命令或 Skill ID 列表 */
  disabledSkillIds: string[]
  /** v1.1 路由模式：手动锁定 / 智能路由 / 大脑协作 */
  routingMode: RoutingMode
  /** 指定多令牌池中作为「大脑」的模型 ID（空字符串表示自动选最强） */
  preferredBrainModelId: string
  /** 指定「大脑」归属令牌 ID */
  preferredBrainTokenId: string
}

export interface BootstrapPayload {
  version: string
  appId: string
  appName: string
  isDev: boolean
  auth: DeviceAuthState
  tokens: PublicTokenInfo[]
  models: ModelDescriptor[]
  pricing: PricingCatalog
  helperModel?: ModelDescriptor
  poolTopology: ModelPoolTopology
  projects: ProjectInfo[]
  threads: ThreadSummary[]
  activeThreadId: string | null
  activeSnapshot: ThreadSnapshot | null
  globalMemories: GlobalMemoryItem[]
  settings: AppSettings
  pets: PetItem[]
  skills: SkillDescriptor[]
}

export interface PendingApprovalEnvelope {
  threadId: string
  request: ToolApprovalRequest
}

export interface WorkerStreamEnvelope {
  threadId: string
  event: AgentEvent
  diff?: FileDiffItem
}

export interface AddManualTokenInput {
  label: string
  group: string
  apiKey: string
  /** 可选自定义网关地址（留空默认易拓网关，支持 OpenAI / Anthropic / DeepSeek 等 BYOK 地址） */
  baseUrl?: string
}

export interface LoginByokInput {
  label?: string
  baseUrl: string
  apiKey: string
}

export interface SendPromptInput {
  threadId: string
  text: string
  attachments?: AttachmentRef[]
  invokedSkills?: SkillInvocationRef[]
  modelId: string
  tokenId: string
  thinkingLevel: ThinkingLevel
  routingMode?: RoutingMode
}

export interface SwitchModelInput {
  threadId: string
  modelId: string
  tokenId: string
  thinkingLevel: ThinkingLevel
}

export interface EstimateCostInput {
  threadId: string
  draftText: string
  attachments?: AttachmentRef[]
  invokedSkillIds?: string[]
  modelId: string
  tokenId: string
  useCheapModel?: boolean
}

export interface WorkDesktopApi {
  bootstrap(): Promise<BootstrapPayload>
  startAuth(entry: 'login' | 'register'): Promise<{ userCode: string }>
  reopenAuth(entry: 'login' | 'register'): Promise<void>
  cancelAuth(): Promise<void>
  loginWithByok(input: LoginByokInput): Promise<BootstrapPayload>
  logout(): Promise<BootstrapPayload>

  addManualToken(input: AddManualTokenInput): Promise<BootstrapPayload>
  removeManualToken(tokenId: string): Promise<BootstrapPayload>
  refreshModels(): Promise<{
    tokens: PublicTokenInfo[]
    models: ModelDescriptor[]
    pricing: PricingCatalog
    helperModel?: ModelDescriptor
    poolTopology: ModelPoolTopology
  }>

  addProject(dirPath?: string): Promise<BootstrapPayload>
  createThread(projectId: string, title?: string): Promise<{ thread: ThreadSummary; snapshot: ThreadSnapshot }>
  selectThread(threadId: string): Promise<ThreadSnapshot>
  deleteThread(threadId: string): Promise<BootstrapPayload>

  sendPrompt(input: SendPromptInput): Promise<void>
  continueThread(input: Omit<SendPromptInput, 'text'>): Promise<void>
  abortThread(threadId: string): Promise<void>
  switchModel(input: SwitchModelInput): Promise<{ coldCacheEstimatedTokens: number }>
  compactThread(threadId: string): Promise<CompactThreadResult>
  abortCompact(threadId: string): Promise<void>
  listSkills(threadId?: string): Promise<SkillDescriptor[]>
  estimateTurnCost(input: EstimateCostInput): Promise<TurnCostEstimate>
  resolveApproval(threadId: string, toolCallId: string, decision: ToolApprovalDecision): Promise<void>

  updateWorkingMemory(threadId: string, memory: WorkingMemory): Promise<WorkingMemory>
  addGlobalMemory(input: { scope: 'global' | 'project'; projectPath?: string; content: string }): Promise<GlobalMemoryItem[]>
  updateGlobalMemory(id: string, content: string): Promise<GlobalMemoryItem[]>
  approveGlobalMemory(id: string): Promise<GlobalMemoryItem[]>
  deleteGlobalMemory(id: string): Promise<GlobalMemoryItem[]>
  updateSettings(partial: Partial<AppSettings>): Promise<AppSettings>

  listPets(): Promise<PetItem[]>
  pickAvatar(): Promise<AppSettings>
  clearAvatar(): Promise<AppSettings>
  importPet(): Promise<{ pets: PetItem[]; importedId?: string }>

  pickAttachments(threadId: string): Promise<AttachmentRef[]>
  ingestAttachmentPaths(threadId: string, paths: string[]): Promise<AttachmentRef[]>
  ingestAttachmentBuffer(
    threadId: string,
    input: { name: string; mimeType: string; bytes: Uint8Array },
  ): Promise<AttachmentRef>
  getPathForFile(file: File): string

  /** 仅开发/E2E 沙箱模式下可用：触发工作进程崩溃并验证自动无损恢复 */
  debugCrashWorker?(): Promise<void>
  /** 仅开发/E2E 沙箱模式下可用：为指定会话注入 50 轮长对话 + 5000 行大 Diff 性能测试夹具 */
  debugSeedLongThread?(threadId: string, rounds?: number): Promise<ThreadSnapshot>

  onAuthChanged(listener: (state: DeviceAuthState) => void): () => void
  onWorkerEvent(listener: (env: WorkerStreamEnvelope) => void): () => void
  onWorkerStatus(listener: (status: { state: 'ready' | 'restarting' | 'recovered'; message?: string }) => void): () => void
  onApprovalRequest(listener: (req: PendingApprovalEnvelope) => void): () => void
  onGlobalMemoryChanged(listener: (items: GlobalMemoryItem[]) => void): () => void
}

export type YituoWorkApi = WorkDesktopApi

declare global {
  interface Window {
    yituoWork: WorkDesktopApi
  }
}
