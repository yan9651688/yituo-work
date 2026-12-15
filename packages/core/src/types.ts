/**
 * 易拓·Work 无头核心类型定义
 * 严格保持零 Electron / 零 DOM 依赖，可独立运行于 Node、Bun 或 utilityProcess。
 */

export type Vendor = 'codex' | 'claude' | 'deepseek' | 'other'

export type WireProtocol =
  | 'openai-responses'
  | 'anthropic-messages'
  | 'deepseek-chat'
  | 'openai-chat'

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'max'

export type ProjectionStrategy = 'pure' | 'working-memory' | 'handoff-brief'

export type RoutingMode = 'manual' | 'auto' | 'brain-collab'

export type ModelTier = 'fast' | 'worker' | 'brain'

export type RouteDecisionStrategy =
  | 'manual'
  | 'l0-single-pool'
  | 'l0-vision'
  | 'l0-skill'
  | 'l0-cache-sticky'
  | 'l0-simple'
  | 'l0-worker'
  | 'l1-classified'
  | 'brain-architect'
  | 'l2-escalation'

export interface ModelPoolTopology {
  brain?: ModelDescriptor
  dispatcher?: ModelDescriptor
  worker?: ModelDescriptor
  visionFallback?: ModelDescriptor
  /** 令牌池是否存在不同价格/能力层级的异构模型 */
  isHeterogeneous: boolean
  /** 经熔断健康检查过滤后可用模型数 */
  healthyModelCount: number
}

export interface RouteDecision {
  mode: RoutingMode
  targetModel: ModelDescriptor
  targetThinking: ThinkingLevel
  tier: ModelTier
  strategy: RouteDecisionStrategy
  reason: string
  /** 是否先唤醒大脑模型执行 1 轮极简架构定盘，再交由 targetModel 工具落地 */
  useArchitectHandoff: boolean
  /** 负责定盘或 L2 失败升档的大脑模型 */
  architectModel?: ModelDescriptor
  dispatcherUsage?: { model: ModelDescriptor; usage: Usage }
}

export interface RouteEventPayload {
  phase: 'dispatched' | 'architect_planning' | 'architect_ready' | 'escalated'
  mode: RoutingMode
  strategy: RouteDecisionStrategy
  modelId: string
  tokenLabel: string
  thinkingLevel: ThinkingLevel
  tier: ModelTier
  reason: string
  tokenId?: string
  architectModelId?: string
  architectTokenId?: string
  planPreview?: string
}

export type ToolAccess = 'workspace' | 'read' | 'none'

export interface Delegation {
  executor: 'fast' | 'worker'
  plan: string
  access: ToolAccess
  verify: 'none' | 'change' | 'test'
  maxTurns: number
}

export type Assignment = Delegation | { executor: 'main' }

export interface TurnReceipt {
  pendingVerification?: 'test' | 'change'
  route?: RouteEventPayload
  stopReason?: StopReason
  canContinue: boolean
  calls: { kind: string; modelId: string; tokenLabel: string; usage: Usage; tools?: string[] }[]
}

export interface TokenPoolEntry {
  /** 本地稳定标识（例如 primary、ext-deepseek-volcano） */
  id: string
  /** 界面展示的极简归属标签（例如 默认令牌、DeepSeek 专组） */
  label: string
  /** 易拓分组名称（来自授权或用户标记） */
  group: string
  /** 来源：设备流主授权或手动补齐 */
  source: 'device-auth' | 'manual'
  /** 令牌密文仅存在于内存或安全存储，不可写入日志和会话 JSONL */
  apiKey: string
  /** 固定易拓网关基地址（含 /v1，例如 https://www.yituohub.si/v1） */
  baseUrl: string
}

export interface ModelDescriptor {
  id: string
  displayName: string
  vendor: Vendor
  /** 优先使用的原生协议 */
  protocol: WireProtocol
  /** 服务端 /v1/models 声明的端点能力集合 */
  supportedEndpoints: string[]
  /** 是否支持服务端 /v1/responses/compact */
  supportsServerCompact: boolean
  /** 是否支持思考/推理模式 */
  supportsReasoning: boolean
  /** 是否支持图像输入 */
  supportsVision: boolean
  /** 上下文窗口上限（tokens） */
  contextWindow: number
  /** 归属令牌条目 ID */
  tokenId: string
  /** 归属令牌展示名 */
  tokenLabel: string
  /** 归属易拓分组 */
  tokenGroup: string
}

export interface ActiveModelBinding {
  model: ModelDescriptor
  token: TokenPoolEntry
  thinkingLevel: ThinkingLevel
  /** 实验用途：强制覆盖走某个协议（如 E1 中强制走 openai-chat 对照） */
  protocolOverride?: WireProtocol
}

export interface TextBlock {
  type: 'text'
  text: string
  /** 原生文本项签名（例如 OpenAI message item id） */
  textSignature?: string
}

export interface ThinkingBlock {
  type: 'thinking'
  thinking: string
  /**
   * 厂商原生推理签名或序列化项：
   * - Codex/OpenAI Responses: JSON 序列化的 reasoning item（含 encrypted_content）
   * - Anthropic: signature 字符串（redacted=true 时存 redacted_thinking.data）
   * - DeepSeek: 'reasoning_content'
   */
  thinkingSignature?: string
  redacted?: boolean
}

export interface ImageBlock {
  type: 'image'
  mimeType: string
  /** Base64 数据（不含 data: 前缀） */
  data: string
}

export interface ToolCallBlock {
  type: 'toolCall'
  id: string
  name: string
  arguments: Record<string, unknown>
}

export type AssistantContentBlock = TextBlock | ThinkingBlock | ToolCallBlock
export type UserContentBlock = TextBlock | ImageBlock

export type AttachmentKind = 'image' | 'text' | 'pdf'

export type SkillSource = 'pstack' | 'builtin-skill' | 'builtin-action' | 'workspace' | 'user'
export type SkillKind = 'command' | 'skill' | 'action'
export type SkillTriggerMode = 'slash' | 'keyword' | 'manual'

export interface SkillInvocationRef {
  id: string
  command: string
  name: string
  source: SkillSource
  triggerMode: SkillTriggerMode
  matchedKeyword?: string
  estimatedTokens?: number
}

export interface SkillDescriptor {
  id: string
  command: string
  name: string
  /** 命令面板中紧跟命令名展示的极简一行中文解释 */
  oneLiner: string
  source: SkillSource
  pluginName: string
  kind: SkillKind
  /** 仅 skill 类型生效的关键词触发词列表 */
  triggers: string[]
  /** 模糊搜索辅助别名 */
  aliases: string[]
  enabled: boolean
  filePath?: string
  estimatedTokens: number
}

export interface SkillEntry extends SkillDescriptor {
  /** 按需单轮注入的完整指令正文（不常驻全局 system prompt） */
  body: string
}

export type CompactionProgressStage =
  | 'scanning'
  | 'summarizing'
  | 'writing'
  | 'done'
  | 'noop'
  | 'cancelled'
  | 'error'

export interface CompactionProgressPayload {
  stage: CompactionProgressStage
  tokensBefore?: number
  tokensAfter?: number
  summarizedCount?: number
  keptCount?: number
  previewText?: string
  summarySource?: 'llm' | 'deterministic'
  modelId?: string
  message?: string
}

export interface AttachmentRef {
  id: string
  kind: AttachmentKind
  name: string
  mimeType: string
  sizeBytes: number
  /** 隔离落盘后的本地磁盘绝对路径（用于按需读图或让 read 工具按需查阅大文件） */
  diskPath: string
  /** 仅用于桌面端预览的受控 URL（如 yituo-att://asset/<threadId>/<file>），不发给上游模型 */
  previewUrl?: string
  width?: number
  height?: number
  /** 小文本或 PDF 提取文本（≤8KB 时直接内联，超出则只留摘要并指引 read 工具读 extractedPath/diskPath） */
  inlineText?: string
  /** PDF 等提取后的纯文本落盘路径（供 read 工具按需读取全本） */
  extractedPath?: string
  lineCount?: number
  pageCount?: number
  /** 该附件预计消耗的输入 Token 数 */
  estimatedTokens: number
}

export interface Usage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

export type StopReason = 'stop' | 'toolUse' | 'length' | 'aborted' | 'error'

export interface SystemMessage {
  role: 'system'
  content: string
  timestamp: number
}

export interface UserMessage {
  role: 'user'
  intent?: 'steer'
  content: string | UserContentBlock[]
  attachments?: AttachmentRef[]
  /** 本轮显式触发或关键词命中的命令/Skill 元信息（仅记录引用，不把长正文写入 JSONL） */
  invokedSkills?: SkillInvocationRef[]
  timestamp: number
}

export interface AssistantMessage {
  role: 'assistant'
  content: AssistantContentBlock[]
  vendor: Vendor
  protocol: WireProtocol
  model: string
  /** 记录本条消息消耗的令牌归属（仅元信息，绝不包含密钥） */
  tokenId?: string
  tokenLabel?: string
  thinkingLevel?: ThinkingLevel
  usage: Usage
  stopReason: StopReason
  errorMessage?: string
  timestamp: number
}

export interface ToolResultMessage {
  role: 'toolResult'
  toolCallId: string
  toolName: string
  content: UserContentBlock[]
  isError: boolean
  details?: Record<string, unknown>
  timestamp: number
}

export type CanonicalMessage =
  | SystemMessage
  | UserMessage
  | AssistantMessage
  | ToolResultMessage

export interface ToolDefinition {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  execute: (
    toolCallId: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolExecutionResult>
}

export interface ToolExecutionContext {
  cwd: string
  artifactDir: string
  signal?: AbortSignal
  onUpdate?: (chunk: string) => void
}

export interface ToolExecutionResult {
  content: UserContentBlock[]
  isError?: boolean
  details?: Record<string, unknown>
}

export type ToolApprovalMode = 'ask-write-and-bash' | 'auto-workspace-write' | 'auto-all'

export interface ToolApprovalRequest {
  edits?: Array<{ oldText: string; newText: string }>
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  reason: string
  outsideWorkspace: boolean
}

export type ToolApprovalDecision = 'allow-once' | 'allow-session' | 'deny'

export interface WorkingMemory {
  goal: string
  nextStep?: string
  decisions: string[]
  modifiedFiles: string[]
  openQuestions: string[]
  updatedAt: string
}

export type GlobalMemoryMode = 'auto' | 'confirm' | 'off'

export interface GlobalMemoryItem {
  id: string
  scope: 'global' | 'project'
  projectPath?: string
  category: 'preference' | 'architecture' | 'convention' | 'fact'
  content: string
  status: 'active' | 'pending'
  sourceSessionId?: string
  createdAt: string
  updatedAt: string
}

export interface ModelStreamDelta {
  type:
    | 'text_delta'
    | 'thinking_delta'
    | 'tool_call_start'
    | 'tool_call_delta'
    | 'tool_call_end'
    | 'usage'
    | 'done'
    | 'error'
  text?: string
  toolCall?: ToolCallBlock
  usage?: Partial<Usage>
  message?: AssistantMessage
  error?: string
}

export type AgentEvent =
  | { type: 'agent_start'; sessionId: string; model: string; vendor: Vendor }
  | { type: 'agent_end'; sessionId: string; stopReason: StopReason; messagesAdded: number; receipt?: TurnReceipt; pendingFollowUps?: string[] }
  | { type: 'turn_start'; turnIndex: number; model: string; vendor: Vendor; tokenLabel: string; tokenId: string; thinkingLevel: ThinkingLevel }
  | { type: 'turn_end'; turnIndex: number; message: AssistantMessage; toolResults: ToolResultMessage[] }
  | {
      type: 'model_switched'
      fromModel?: string
      fromVendor?: Vendor
      toModel: string
      toVendor: Vendor
      tokenLabel: string
      coldCacheEstimatedTokens: number
    }
  | { type: 'message_start'; role: CanonicalMessage['role']; model?: string; vendor?: Vendor }
  | { type: 'message_delta'; kind: 'text' | 'thinking'; delta: string }
  | { type: 'message_end'; message: CanonicalMessage }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | { type: 'tool_execution_update'; toolCallId: string; toolName: string; chunk: string }
  | {
      type: 'tool_execution_end'
      toolCallId: string
      toolName: string
      isError: boolean
      durationMs: number
      details?: Record<string, unknown>
    }
  | { type: 'working_memory_updated'; memory: WorkingMemory }
  | ({ type: 'route_decision' } & RouteEventPayload)
  | ({ type: 'compaction_progress' } & CompactionProgressPayload)
  | {
      type: 'compaction_completed'
      tokensBefore: number
      tokensAfter?: number
      summarizedCount?: number
      keptFromEntryId: string
      summaryPreview: string
    }
  | { type: 'memory_error'; message: string }
  | { type: 'error'; message: string }

export function emptyUsage(): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  }
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0
  // 混合中英文保守估算：ASCII 约 4 chars/token，非 ASCII 约 1.5 chars/token
  let ascii = 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++
    else nonAscii++
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5)
}

export function estimateAttachmentTokens(att: AttachmentRef): number {
  if (att.kind === 'image') {
    return typeof att.estimatedTokens === 'number' && Number.isFinite(att.estimatedTokens) && att.estimatedTokens > 0
      ? Math.ceil(att.estimatedTokens)
      : 1200
  }
  if (typeof att.estimatedTokens === 'number' && Number.isFinite(att.estimatedTokens) && att.estimatedTokens >= 0) {
    return Math.ceil(att.estimatedTokens)
  }
  return att.inlineText ? estimateTextTokens(att.inlineText) : 0
}

export function estimateMessagesTokens(messages: readonly CanonicalMessage[]): number {
  let total = 0
  for (const msg of messages) {
    total += 4
    if (msg.role === 'system') {
      total += estimateTextTokens(msg.content)
    } else if (msg.role === 'user') {
      let existingImages = 0
      let combinedText = ''
      if (typeof msg.content === 'string') {
        total += estimateTextTokens(msg.content)
        combinedText = msg.content
      } else {
        const textParts: string[] = []
        for (const block of msg.content) {
          if (block.type === 'text') {
            total += estimateTextTokens(block.text)
            textParts.push(block.text)
          } else {
            total += 1200
            existingImages++
          }
        }
        combinedText = textParts.join('\n')
      }
      if (msg.attachments && msg.attachments.length > 0) {
        for (const att of msg.attachments) {
          if (att.kind === 'image') {
            if (existingImages > 0) {
              existingImages--
              continue
            }
            if (combinedText.includes(`[图片附件：${att.name}`)) {
              continue
            }
            total += estimateAttachmentTokens(att)
          } else {
            if (combinedText.includes(`<attachment name="${att.name}"`)) {
              continue
            }
            total += estimateAttachmentTokens(att)
          }
        }
      }
    } else if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'text') total += estimateTextTokens(block.text)
        else if (block.type === 'thinking') total += estimateTextTokens(block.thinking)
        else total += estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.arguments))
      }
    } else if (msg.role === 'toolResult') {
      for (const block of msg.content) {
        total += block.type === 'text' ? estimateTextTokens(block.text) : 1200
      }
    }
  }
  return total
}
