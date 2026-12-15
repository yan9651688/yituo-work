/**
 * 易拓·Work 无头代理循环（靠近 pi-agent-core 设计）
 *
 * 职责极简清晰：
 * - 维护单线程会话树（SessionStore）、4 个原子工具、双层记忆（WorkingMemory + GlobalMemory）；
 * - 发射不可变 AgentEvent 流供 Electron 主进程 / utilityProcess / CLI 消费；
 * - 支持任意轮次、工具执行中断后、强杀恢复后跨 Codex / Claude / DeepSeek 自由切模型接力；
 * - 支持三种上下文投影策略（pure / working-memory / handoff-brief），可直接用于 E2 对照实验；
 * - 生产级容错与队列：429/529/5xx/网络断流指数退避重试（尊重 Retry-After、支持 Abort 立即打断）、
 *   上下文溢出自动触发 1 次客户端压缩并续跑重试（防死循环）、运行中 steer / queueFollowUp 排队。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { isContextOverflow as piIsContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import type { AssistantMessage as PiAssistantMessage } from '@earendil-works/pi-ai'
import { compactSessionClientPi } from './compaction'
import { computeModelPoolTopology, generateArchitectPlan, routeTurnSmart, type ModelResultHandler, type RoutingPool } from './router'
import { preferredConnection } from './connections'
import { historyBrief, previousAssistant, projectCompletedHistory, projectRunningTurn, permitsTool, restrictToolAccess } from './context'
import { renderInvokedSkillsContext, toSkillInvocationRef } from './skills'
import {
  createEmptyWorkingMemory,
  GlobalMemoryStore,
  renderWorkingMemoryBlock,
  updateWorkingMemoryFromTurn,
} from './memory'
import { editTaskMemory } from './memory-text'
import { EMPTY_MODEL_RESPONSE, streamModel, type StreamModelMetrics, type StreamModelOutput } from './providers'
import { SessionStore } from './session'
import { createCoreTools, evaluateToolApproval, parseEditItems } from './tools'
import { mapWireProtocolToPiApi } from './transform'
import {
  emptyUsage,
  estimateMessagesTokens,
  type ActiveModelBinding,
  type AgentEvent,
  type AttachmentRef,
  type Delegation,
  type ModelDescriptor,
  type RouteEventPayload,
  type ThinkingLevel,
  type CanonicalMessage,
  type ProjectionStrategy,
  type RouteDecision,
  type SkillEntry,
  type SkillInvocationRef,
  type StopReason,
  type TextBlock,
  type ToolAccess,
  type ToolApprovalDecision,
  type ToolApprovalMode,
  type ToolApprovalRequest,
  type ToolCallBlock,
  type ToolDefinition,
  type ToolResultMessage,
  type UserContentBlock,
  type UserMessage,
  type WorkingMemory,
} from './types'

export type AgentEventListener = (event: AgentEvent) => void

export interface AgentEngineOptions {
  session: SessionStore
  binding: ActiveModelBinding
  cwd: string
  artifactDir: string
  systemPrompt?: string
  tools?: ToolDefinition[]
  globalMemory?: GlobalMemoryStore
  projectionStrategy?: ProjectionStrategy
  approvalMode?: ToolApprovalMode
  requestApproval?: (req: ToolApprovalRequest, signal: AbortSignal) => Promise<ToolApprovalDecision>
  /** 触发自动客户端压缩的上下文占用比例（默认 0.85） */
  autoCompactRatio?: number
  /** 可选：用于自动压缩/溢出自愈的便宜摘要模型绑定 */
  summarizerBinding?: ActiveModelBinding
  /** 最大单次 prompt 内部工具循环轮数（防死循环，默认 24） */
  maxTurns?: number
  /** 瞬态错误（429/529/5xx/网络断流）最大重试次数（默认 2） */
  maxStreamRetries?: number
  /** 指数退避初始等待毫秒数（默认 1000） */
  retryBaseDelayMs?: number
  /** 单次重试等待上限毫秒数（默认 60000） */
  maxRetryDelayMs?: number
  /** 测试可注入的可中断 sleep 实现 */
  sleepImpl?: (ms: number, signal: AbortSignal) => Promise<boolean>
  fetchImpl?: typeof fetch
  onModelResult?: ModelResultHandler
}

export interface PromptRunSummary {
  stopReason: StopReason
  turns: number
  messagesAdded: number
  pendingFollowUps?: string[]
  metrics: StreamModelMetrics[]
  workingMemory: WorkingMemory
}

const ANSWER_PROMPT = '你是易拓·Work 的本地助手。依据已有资料回答。用户限定格式时只输出结果，严格遵守所问字段的顺序、分隔符、行数和缺失值约定，不额外添加标签、排版或解释。'
const READ_ONLY_PROMPT = '你是易拓·Work 的本地助手。优先用现有资料，按需读取。遵守用户指定的输出格式。'

const DEFAULT_SYSTEM_PROMPT = `你是易拓·Work 的本地助手。按用户限定的范围和格式完成任务。
修改文件前先用 read 或 bash 核实内容。优先用 edit 精确修改，创建或重写用 write。
关键改动后跑相关测试，失败则查因。可用「决定：」或「根因：」记录结论。
工具结果已满足要求时直接回答。除非用户要求复测或条件变化，不重复成功的操作。`

const TERMINAL_RATE_OR_AUTH_RE =
  /insufficient_quota|available balance|out of budget|quota exceeded|billing|invalid_api_key|incorrect api key|unauthorized|forbidden|permission_denied|GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached/i

const TRANSIENT_STREAM_ERROR_RE =
  /ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network|fetch failed|stream ended|terminated|overloaded|rate.?limit|too many requests|529|502|503|504|temporarily unavailable|upstream/i

const EXTRA_OVERFLOW_RE = /上下文(?:长度)?(?:超限|超出|过长)|context[_ ]?window[_ ]?exceeded|context[_ ]?length[_ ]?exceeded/i

const INLINE_ATTACHMENT_MAX_CHARS = 8192

function formatAttachmentSize(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return '0 B'
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
}

function isTextAttachmentTruncated(att: AttachmentRef): boolean {
  if (!att.inlineText || !att.inlineText.trim()) return true
  if (att.inlineText.length > INLINE_ATTACHMENT_MAX_CHARS) return true
  if (Buffer.byteLength(att.inlineText, 'utf8') > INLINE_ATTACHMENT_MAX_CHARS) return true
  if (att.kind === 'text' && att.sizeBytes > INLINE_ATTACHMENT_MAX_CHARS) return true
  if (att.kind === 'pdf' && att.extractedPath && existsSync(att.extractedPath)) {
    try {
      if (statSync(att.extractedPath).size > INLINE_ATTACHMENT_MAX_CHARS) return true
    } catch {
      // 忽略 stat 异常，按 inlineText 兜底判断
    }
  }
  return false
}

function assembleTextOrPdfAttachment(att: AttachmentRef): string {
  const targetPath = att.extractedPath || att.diskPath
  if (att.kind === 'text' && att.sizeBytes === 0 && !att.inlineText?.trim()) {
    return `<attachment name="${att.name}" kind="text" path="${targetPath}">\n[空文件]\n</attachment>`
  }
  const truncated = isTextAttachmentTruncated(att)
  if (!truncated && att.inlineText) {
    return `<attachment name="${att.name}" kind="${att.kind}" path="${targetPath}">\n${att.inlineText}\n</attachment>`
  }

  const metaParts: string[] = [formatAttachmentSize(att.sizeBytes)]
  if (typeof att.lineCount === 'number' && att.lineCount > 0) {
    metaParts.push(`${att.lineCount} 行`)
  }
  if (typeof att.pageCount === 'number' && att.pageCount > 0) {
    metaParts.push(`${att.pageCount} 页`)
  }
  const metaDesc = metaParts.join('，')
  const preview = att.inlineText ? att.inlineText.slice(0, 2048).trimEnd() : ''

  const lines: string[] = [
    `<attachment name="${att.name}" kind="${att.kind}" path="${targetPath}" meta="${metaDesc}" truncated="true">`,
  ]
  if (preview) {
    lines.push(preview)
    lines.push('')
  }
  if (!preview && att.kind === 'pdf') {
    lines.push(`[未提取到可选文本，文件路径：${targetPath}（${metaDesc}）。请结合上下文或检查原文件。]`)
  } else {
    lines.push(`[文件较大仅保留摘要预览，完整内容位于：${targetPath}（${metaDesc}）。请使用 read 工具按 offset/limit 分段阅读。]`)
  }
  lines.push('</attachment>')
  return lines.join('\n')
}

function assembleUserMessageForModel(msg: UserMessage, supportsVision: boolean): UserMessage {
  if (!msg.attachments || msg.attachments.length === 0) {
    return msg
  }

  const blocks: UserContentBlock[] = []
  let existingImagesRemaining = 0
  if (typeof msg.content === 'string') {
    if (msg.content.trim().length > 0) {
      blocks.push({ type: 'text', text: msg.content })
    }
  } else {
    for (const block of msg.content) {
      if (block.type === 'image') {
        if (supportsVision) {
          blocks.push(block)
          existingImagesRemaining++
        }
      } else {
        blocks.push(block)
      }
    }
  }

  const existingTextSnapshot = blocks
    .filter((b): b is TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')

  for (const att of msg.attachments) {
    if (att.kind === 'image') {
      if (supportsVision) {
        if (existingImagesRemaining > 0) {
          existingImagesRemaining--
          continue
        }
        if (att.diskPath && existsSync(att.diskPath)) {
          try {
            const raw = readFileSync(att.diskPath)
            blocks.push({
              type: 'image',
              mimeType: att.mimeType || 'image/png',
              data: raw.toString('base64'),
            })
          } catch {
            blocks.push({
              type: 'text',
              text: `[图片附件：${att.name}（本地文件读取失败）]`,
            })
          }
        } else {
          blocks.push({
            type: 'text',
            text: `[图片附件：${att.name}（本地文件不存在）]`,
          })
        }
      } else {
        if (!existingTextSnapshot.includes(`[图片附件：${att.name}`)) {
          blocks.push({
            type: 'text',
            text: `[图片附件：${att.name}（当前模型不支持视觉，请结合已有上下文继续）]`,
          })
        }
      }
    } else {
      if (!existingTextSnapshot.includes(`<attachment name="${att.name}"`)) {
        blocks.push({
          type: 'text',
          text: assembleTextOrPdfAttachment(att),
        })
      }
    }
  }

  if (blocks.length === 0) {
    return { ...msg, content: '' }
  }

  const hasImageBlock = blocks.some((b) => b.type === 'image')
  if (!hasImageBlock) {
    const merged = blocks
      .filter((b): b is TextBlock => b.type === 'text')
      .map((b) => b.text)
      .filter((t) => t.length > 0)
      .join('\n\n')
    return {
      ...msg,
      content: merged,
    }
  }

  return {
    ...msg,
    content: blocks,
  }
}

function verificationPrompt(check: 'change' | 'test' | undefined): string | undefined {
  if (check === 'test') return '缺少通过的测试结果，请验证'
  if (check === 'change') return '未发现文件改动，请验证'
}

function defaultAbortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, Math.max(0, ms))
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 判断一次模型调用结果是否属于上下文超限/溢出 */
export function isContextOverflowOutput(output: StreamModelOutput, contextWindow?: number): boolean {
  const { message, metrics } = output
  if (message.stopReason === 'error' && metrics.httpStatus === 413) {
    return true
  }
  if (message.stopReason === 'error' && message.errorMessage && EXTRA_OVERFLOW_RE.test(message.errorMessage)) {
    return true
  }
  const piLike: PiAssistantMessage = {
    role: 'assistant',
    content: [],
    api: mapWireProtocolToPiApi(message.protocol),
    provider: message.vendor,
    model: message.model,
    usage: {
      input: message.usage.inputTokens,
      output: message.usage.outputTokens,
      cacheRead: message.usage.cacheReadTokens,
      cacheWrite: message.usage.cacheWriteTokens,
      totalTokens: message.usage.totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: message.stopReason,
    errorMessage: message.errorMessage,
    timestamp: message.timestamp,
  }
  return piIsContextOverflow(piLike, contextWindow)
}

/** 判断一次失败响应是否属于可重试的瞬态错误（429 / 529 / 5xx / 网络断流） */
export function isRetryableStreamFailure(output: StreamModelOutput, contextWindow?: number): boolean {
  const { message, metrics } = output
  if (message.stopReason !== 'error') return false
  if (isContextOverflowOutput(output, contextWindow)) return false

  const errText = message.errorMessage ?? ''
  if (TERMINAL_RATE_OR_AUTH_RE.test(errText)) return false

  const status = metrics.httpStatus
  if (status === 429 || status === 529 || status === 408 || status >= 500 || status === 0) {
    return true
  }
  if (status >= 400 && status < 500) {
    return false
  }
  // HTTP 200 后流中途断开/网关过载等异常
  return errText === EMPTY_MODEL_RESPONSE || TRANSIENT_STREAM_ERROR_RE.test(errText)
}

export class AgentEngine {
  readonly session: SessionStore
  private binding: ActiveModelBinding
  private readonly cwd: string
  private readonly artifactDir: string
  private readonly baseSystemPrompt?: string
  private readonly tools: ToolDefinition[]
  private readonly toolsByName: Map<string, ToolDefinition>
  private readonly globalMemory?: GlobalMemoryStore
  private projectionStrategy: ProjectionStrategy
  private approvalMode: ToolApprovalMode
  private readonly requestApproval?: (req: ToolApprovalRequest, signal: AbortSignal) => Promise<ToolApprovalDecision>
  private readonly sessionApprovedTools = new Set<string>()
  private readonly autoCompactRatio: number
  private readonly summarizerBinding?: ActiveModelBinding
  private readonly maxTurns: number
  private readonly maxStreamRetries: number
  private readonly retryBaseDelayMs: number
  private readonly maxRetryDelayMs: number
  private readonly sleepImpl: (ms: number, signal: AbortSignal) => Promise<boolean>
  private readonly fetchImpl?: typeof fetch

  private workingMemory: WorkingMemory
  private pendingHandoffBrief: string | null = null
  private activeTurnSkillEntries: SkillEntry[] = []
  private delegation?: Delegation
  private userAccess: ToolAccess = 'workspace'
  private route?: RouteEventPayload
  private reviewReason?: string
  private workerTurns = 0
  private currentText = ''
  private turnMemory = ''
  private readonly onModelResult?: AgentEngineOptions['onModelResult']
  private escalationBinding: ActiveModelBinding | null = null
  private consecutiveToolErrorTurns = 0
  private listeners = new Set<AgentEventListener>()
  private abortController?: AbortController
  private running = false
  private steerQueue: string[] = []
  private followUpQueue: string[] = []

  constructor(options: AgentEngineOptions) {
    this.session = options.session
    this.binding = options.binding
    this.cwd = options.cwd
    this.artifactDir = options.artifactDir
    this.baseSystemPrompt = options.systemPrompt
    this.tools = options.tools ?? createCoreTools({
      readHistory: this.session.getPathToLeaf().flatMap(entry =>
        entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'read' ? [entry.message] : []),
    })
    this.toolsByName = new Map(this.tools.map((t) => [t.name, t]))
    this.globalMemory = options.globalMemory
    this.projectionStrategy = options.projectionStrategy ?? 'working-memory'
    this.approvalMode = options.approvalMode ?? 'auto-all'
    this.requestApproval = options.requestApproval
    this.autoCompactRatio = options.autoCompactRatio ?? 0.85
    this.summarizerBinding = options.summarizerBinding
    this.maxTurns = options.maxTurns ?? 24
    this.maxStreamRetries = Math.max(0, options.maxStreamRetries ?? 2)
    this.retryBaseDelayMs = Math.max(1, options.retryBaseDelayMs ?? 1000)
    this.maxRetryDelayMs = Math.max(100, options.maxRetryDelayMs ?? 60_000)
    this.sleepImpl = options.sleepImpl ?? defaultAbortableSleep
    this.fetchImpl = options.fetchImpl
    this.onModelResult = options.onModelResult
    this.workingMemory = options.session.getLatestWorkingMemory() ?? createEmptyWorkingMemory()
  }

  get activeBinding(): ActiveModelBinding {
    return this.binding
  }

  get currentWorkingMemory(): WorkingMemory {
    return this.workingMemory
  }

  get isRunning(): boolean {
    return this.running
  }

  get pendingSteerCount(): number {
    return this.steerQueue.length
  }

  get pendingFollowUpCount(): number {
    return this.followUpQueue.length
  }

  setProjectionStrategy(strategy: ProjectionStrategy): void {
    this.projectionStrategy = strategy
  }

  setApprovalMode(mode: ToolApprovalMode): void {
    if (mode !== this.approvalMode) this.sessionApprovedTools.clear()
    this.approvalMode = mode
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 单个订阅方异常不破坏内核状态机
      }
    }
  }

  /** 运行中排队一条高优先级纠偏/插队指令：当前工具结束后立即打断剩余工具批次并交给下一轮模型处理 */
  steer(text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    this.steerQueue.push(trimmed)
  }

  /** 运行中排队一条追问消息：待当前任务自然收敛（无工具调用）后按 FIFO 顺序自动继续执行 */
  queueFollowUp(text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    this.followUpQueue.push(trimmed)
  }

  /** 清空尚未消费的 steer 与 follow-up 队列 */
  clearQueues(): void {
    this.steerQueue.length = 0
    this.followUpQueue.length = 0
  }

  /** 立即中止正在进行的流式响应、退避等待与终端子进程 */
  abort(): void {
    if (!this.running) this.clearQueues()
    this.abortController?.abort()
  }

  /**
   * 随时跨厂商/跨令牌切换模型：
   * - 写入 tree JSONL `model_change` 节点；
   * - 计算跨厂商切换时的冷缓存重传预估 tokens；
   * - 当投影策略为 `handoff-brief` 时，生成一次性轻量交接摘要。
   */
  async switchModel(next: ActiveModelBinding, options?: { generateHandoffWith?: ActiveModelBinding }): Promise<{
    coldCacheEstimatedTokens: number
    handoffGenerated: boolean
  }> {
    if (this.running) throw new Error('请先停止当前任务再换模型')
    return this.activateModel(next, options)
  }

  private async activateModel(next: ActiveModelBinding, options?: { generateHandoffWith?: ActiveModelBinding }) {
    const prev = this.binding
    const isVendorChanged = prev.model.vendor !== next.model.vendor || prev.model.id !== next.model.id ||
      prev.token.id !== next.token.id
    if (!isVendorChanged) {
      if (prev.thinkingLevel !== next.thinkingLevel) this.session.appendThinkingLevelChange(next.thinkingLevel)
      this.binding = next
      return { coldCacheEstimatedTokens: 0, handoffGenerated: false }
    }
    const projected = this.session.buildProjectedMessages().messages
    const coldCacheEstimatedTokens = isVendorChanged ? estimateMessagesTokens(projected) : 0

    this.sessionApprovedTools.clear()
    if (projected.some(m => m.role === 'assistant')) {
      this.session.appendModelChange(next.model.vendor, next.model.id, next.token.id, next.token.label)
    }
    this.binding = next

    let handoffGenerated = false
    this.pendingHandoffBrief = null
    if (this.projectionStrategy === 'handoff-brief' && projected.some(m => m.role === 'assistant')) {
      this.pendingHandoffBrief = await this.generateHandoffBrief(
        projected,
        options?.generateHandoffWith ?? next,
      )
      handoffGenerated = Boolean(this.pendingHandoffBrief)
    }

    this.emit({
      type: 'model_switched',
      fromModel: prev.model.id,
      fromVendor: prev.model.vendor,
      toModel: next.model.id,
      toVendor: next.model.vendor,
      tokenLabel: next.token.label,
      coldCacheEstimatedTokens,
    })

    return { coldCacheEstimatedTokens, handoffGenerated }
  }

  private async generateHandoffBrief(
    history: readonly CanonicalMessage[],
    binding: ActiveModelBinding,
  ): Promise<string> {
    const recentPreview = historyBrief(history)

    const out = await streamModel({
      binding,
      messages: [
        {
          role: 'system',
          content: '你是跨模型任务交接助手。请用 5 行以内中文总结当前任务状态、已改文件、已定位根因与下一步动作，不要废话。',
          timestamp: Date.now(),
        },
        { role: 'user', content: recentPreview, timestamp: Date.now() },
      ],
      tools: [],
      enablePromptCache: false,
      signal: this.abortController?.signal,
      maxOutputTokens: 192,
      fetchImpl: this.fetchImpl,
    })

    this.onModelResult?.(binding.token.id, out)
    const brief = out.message.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()

    this.session.appendUsage('handoff_brief', binding.model.vendor, binding.model.id, binding.token.label, out.message.usage)
    if (out.message.stopReason === 'stop' && brief) {
      return brief
    }
    return renderWorkingMemoryBlock(this.workingMemory)
  }

  updateTask(input: Pick<WorkingMemory, 'goal' | 'nextStep'>): WorkingMemory {
    if (this.running) throw new Error('任务完成后可编辑目标')
    const next = editTaskMemory(this.workingMemory, input)
    this.session.appendWorkingMemory(next)
    this.workingMemory = next
    return next
  }

  private get toolAccess(): ToolAccess {
    const delegated = this.delegation?.access
    if (!this.tools.length || this.userAccess === 'none' || delegated === 'none') return 'none'
    if (this.userAccess === 'read' || delegated === 'read') return this.toolsByName.has('read') ? 'read' : 'none'
    return 'workspace'
  }

  private get pendingToolAccess(): ToolAccess {
    const access = this.steerQueue.reduce<ToolAccess>(restrictToolAccess, this.toolAccess)
    return access === 'read' && !this.toolsByName.has('read') ? 'none' : access
  }

  private beginContext(text: string): void {
    this.currentText = text
    const { goal, nextStep, decisions, modifiedFiles, openQuestions } = this.workingMemory
    this.turnMemory = (!goal || text.trim() === goal) && !nextStep && !decisions.length && !modifiedFiles.length && !openQuestions.length
      ? '' : renderWorkingMemoryBlock({
          ...this.workingMemory, decisions: decisions.slice(-6), modifiedFiles: modifiedFiles.slice(-12),
          openQuestions: openQuestions.slice(-3),
        })
  }

  private recordUserMessage(
    userText: string,
    attachments?: AttachmentRef[],
    invokedSkills?: SkillInvocationRef[],
    intent?: 'steer',
  ): CanonicalMessage {
    const normalizedAttachments = attachments && attachments.length > 0 ? [...attachments] : undefined
    const normalizedSkills = invokedSkills && invokedSkills.length > 0 ? [...invokedSkills] : undefined
    const userMessage: UserMessage = {
      role: 'user',
      content: userText,
      ...(intent && { intent }),
      ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
      ...(normalizedSkills ? { invokedSkills: normalizedSkills } : {}),
      timestamp: Date.now(),
    }
    this.session.appendMessage(userMessage)
    this.emit({ type: 'message_start', role: 'user' })
    this.emit({ type: 'message_end', message: userMessage })

    const memoryText =
      userText.trim() ||
      (normalizedAttachments ? `附件：${normalizedAttachments.map((a) => a.name).join('、')}` : '')
    this.workingMemory = updateWorkingMemoryFromTurn(this.workingMemory, { userText: memoryText })
    this.session.appendWorkingMemory(this.workingMemory)
    this.emit({ type: 'working_memory_updated', memory: this.workingMemory })

    this.userAccess = restrictToolAccess(this.toolAccess, userText)
    this.beginContext(memoryText)
    try {
      this.globalMemory?.extractFromMessages([userMessage], this.cwd, this.session.header.id)
    } catch {
      this.emit({ type: 'memory_error', message: '记忆未保存，请检查本地文件' })
    }
    return userMessage
  }

  private publishRoute(
    phase: RouteEventPayload['phase'], binding: ActiveModelBinding, tier: RouteEventPayload['tier'],
    decision: Pick<RouteEventPayload, 'mode' | 'strategy' | 'reason'>, architect?: ActiveModelBinding,
  ): void {
    this.route = {
      phase, tier, mode: decision.mode, strategy: decision.strategy, reason: decision.reason,
      modelId: binding.model.id, tokenId: binding.token.id, tokenLabel: binding.token.label,
      thinkingLevel: binding.thinkingLevel, architectModelId: architect?.model.id,
      architectTokenId: architect?.token.id, planPreview: this.delegation?.plan.slice(0, 220),
    }
    this.session.appendRoute(this.route, this.delegation)
    this.emit({ type: 'route_decision', ...this.route })
  }

  private async dispatch(
    decision: RouteDecision, pool: RoutingPool,
    history: CanonicalMessage[], signal: AbortSignal,
  ): Promise<void> {
    const bindingFor = (model: ModelDescriptor, level: ThinkingLevel): ActiveModelBinding => {
      const token = pool.tokensPool.find(t => t.id === model.tokenId)
      if (!token) throw new Error('模型连接已失效，请重新选择')
      return { model, token, thinkingLevel: model.supportsReasoning ? level : 'off' }
    }
    if (decision.dispatcherUsage) {
      const { model, usage } = decision.dispatcherUsage
      this.session.appendUsage('dispatcher', model.vendor, model.id, model.tokenLabel, usage)
    }
    if (signal.aborted) return
    let executor = bindingFor(decision.targetModel, decision.targetThinking)
    const main = decision.architectModel && bindingFor(decision.architectModel, 'high')
    if (decision.mode === 'manual') {
      await this.activateModel(executor)
      return
    }
    this.escalationBinding = main ?? null
    if (!decision.useArchitectHandoff || !main) {
      await this.activateModel(executor)
      this.publishRoute('dispatched', executor, decision.tier, decision, main)
      return
    }
    this.publishRoute('architect_planning', { ...main, thinkingLevel: 'off' }, 'brain', decision, main)
    if (signal.aborted) return
    const fast = computeModelPoolTopology(pool.models, pool.catalog, pool).dispatcher ?? executor.model
    const fastIsMain = fast.id === main.model.id
    const scope = this.pendingToolAccess
    const result = await generateArchitectPlan({
      candidates: { worker: executor.model, fast: fastIsMain ? undefined : fast },
      readOnly: scope === 'read', cwd: scope === 'none' ? null : this.cwd,
      onModelResult: this.onModelResult,
      architectBinding: main, userText: [this.currentText, ...this.steerQueue].join('\n'), workingMemoryBlock: this.turnMemory,
      recentContextPreview: historyBrief(history), signal, fetchImpl: this.fetchImpl,
    })
    if (result) {
      this.session.appendUsage('architect_plan', main.model.vendor, main.model.id, main.token.label, result.usage)
    }
    if (signal.aborted) return
    const assignment = result?.assignment
    const allowed = this.pendingToolAccess
    if (assignment && assignment.executor !== 'main' &&
      (allowed === 'workspace' || allowed === assignment.access || assignment.access === 'none')) {
      if (assignment.executor === 'fast') {
        executor = bindingFor(fastIsMain ? main.model : fast, 'off')
        if (fastIsMain) this.escalationBinding = null
      }
      this.delegation = {
        ...assignment, maxTurns: Math.min(assignment.maxTurns, Math.max(1, this.maxTurns - 2)),
      }
    } else {
      executor = main
      this.escalationBinding = null
    }
    await this.activateModel(executor)
    const delegated = this.escalationBinding && this.delegation
    const tier = delegated?.executor ?? 'brain'
    const reason = !delegated ? (this.pendingToolAccess === 'read' ? '主模型只读' : '主模型直接处理') :
      delegated.access === 'none' ? '委派回答' : delegated.access === 'read' ? '委派只读任务' : '主模型已分工'
    this.publishRoute('architect_ready', executor, tier, { ...decision, reason }, main)
  }

  async prompt(
    userText: string,
    attachments?: AttachmentRef[],
    options?: {
      skillEntries?: SkillEntry[]
      invokedSkills?: SkillInvocationRef[]
      routing?: RoutingPool
    },
  ): Promise<PromptRunSummary> {
    if (this.running) throw new Error('请等待任务完成或先停止')
    const entries = options?.skillEntries?.filter(s => s.enabled && s.body.trim()) ?? []
    const refs = options?.invokedSkills?.length ? options.invokedSkills : entries.map(e => toSkillInvocationRef(e, 'manual'))
    this.activeTurnSkillEntries = entries
    return this.runLoop(1, options?.routing, signal =>
      this.startTask(userText, signal, options?.routing, attachments, refs))
  }

  private resetTask() {
    this.activeTurnSkillEntries = []
    this.delegation = undefined
    this.userAccess = 'workspace'
    this.route = undefined
    this.reviewReason = undefined
    this.consecutiveToolErrorTurns = 0
    this.workerTurns = 0
    this.escalationBinding = null
  }

  private async startTask(
    userText: string, signal: AbortSignal, pool?: RoutingPool,
    attachments?: AttachmentRef[], refs?: SkillInvocationRef[],
  ): Promise<void> {
    const history = pool ? this.session.buildProjectedMessages().messages : []
    this.recordUserMessage(userText, attachments, refs)
    if (!pool || signal.aborted) return
    const last = previousAssistant(history)
    const decision = await routeTurnSmart({
      ...pool, draftText: userText, attachments, invokedSkills: refs, onModelResult: this.onModelResult,
      history: projectCompletedHistory(history, this.binding.model), currentModel: this.binding.model,
      currentThinking: this.binding.thinkingLevel, fetchImpl: this.fetchImpl, signal,
      lastAssistantModel: last && { vendor: last.vendor, modelId: last.model, tokenId: last.tokenId },
    })
    await this.dispatch(decision, pool, history, signal)
  }

  async continueRun(options?: { routing?: RoutingPool; skillEntries?: SkillEntry[] }): Promise<PromptRunSummary> {
    if (this.running) throw new Error('当前会话正在运行中')
    const receipt = this.session.getTurnReceipt()
    if (!receipt?.canContinue) throw new Error('没有未完成的任务')
    const pool = options?.routing
    const resumeReason = verificationPrompt(receipt.pendingVerification) ?? '接续中断的任务'
    const entries = this.session.latestTurn()
    const user = entries[0]
    if (user?.type !== 'message' || user.message.role !== 'user') throw new Error('没有可以继续的任务')
    const message = user.message
    const saved = entries.findLast(e => e.type === 'route')
    this.beginContext(typeof message.content === 'string' ? message.content : historyBrief([message]))
    this.activeTurnSkillEntries = options?.skillEntries?.filter(s => s.enabled) ?? []
    this.delegation = saved?.delegation
    for (const entry of entries) {
      if (entry.type === 'message' && entry.message.role === 'user' && typeof entry.message.content === 'string') {
        this.userAccess = restrictToolAccess(this.toolAccess, entry.message.content)
      }
    }
    this.route = saved?.route
    this.workerTurns = entries.filter(e => e.type === 'message' && e.message.role === 'assistant').length
    return this.runLoop(0, pool, async () => {
      const current = this.binding
      let resume = current
      if (pool && pool.mode !== 'manual') {
        const selected = preferredConnection(current.model.id, pool)
        if (selected && selected !== current.token.id) {
          const model = pool.models.find(m => m.id === current.model.id && m.tokenId === selected)
          const token = pool.tokensPool.find(t => t.id === selected)
          if (!model || !token || pool.unhealthyTokenIds?.has(selected)) throw new Error('指定连接不可用，请重新选择模型')
          resume = { model, token, thinkingLevel: model.supportsReasoning ? current.thinkingLevel : 'off' }
        }
      }
      if (pool && pool.mode !== 'manual' && saved && saved.route.phase !== 'escalated') {
        const id = saved.route.architectModelId
        const selected = id && (preferredConnection(id, pool) ?? saved.route.architectTokenId)
        const model = pool.models.find(m => m.id === id && m.tokenId === selected)
        const token = model && pool.tokensPool.find(t => t.id === model.tokenId)
        if (model && token && !pool.unhealthyTokenIds?.has(token.id) &&
          (saved.route.phase === 'architect_planning' || model.id !== resume.model.id || token.id !== resume.token.id)) {
          this.escalationBinding = { model, token, thinkingLevel: model.supportsReasoning ? 'high' : 'off' }
        }
      }
      if (resume !== current) await this.activateModel(resume)
      if (saved && (!pool || pool.mode === 'manual')) {
        this.reviewReason = resumeReason
        this.publishRoute('dispatched', this.binding, 'worker', {
          mode: 'manual', strategy: 'manual', reason: '指定模型接续',
        })
      } else if (saved?.route.phase === 'architect_planning' && this.escalationBinding) {
        await this.escalate('规划中断，主模型接手')
      } else if (this.escalationBinding && this.delegation && this.workerTurns >= this.delegation.maxTurns) {
        await this.escalate('委派轮数已用完，核查已有结果')
      } else {
        this.reviewReason = resumeReason
        if (saved && pool && (saved.route.phase === 'architect_planning' ||
          saved.route.tokenId !== this.binding.token.id || saved.route.modelId !== this.binding.model.id)) {
          this.publishRoute('dispatched', this.binding, 'worker', {
            mode: pool.mode, strategy: 'l0-worker', reason: '当前模型接续',
          }, this.escalationBinding ?? undefined)
        }
      }
    })
  }

  private async escalate(reason: string): Promise<void> {
    const main = this.escalationBinding
    if (!main) return
    this.escalationBinding = null
    this.reviewReason = reason
    await this.activateModel(main)
    this.publishRoute('escalated', main, 'brain', {
      mode: this.route?.mode ?? 'auto', strategy: 'l2-escalation', reason,
    }, main)
  }

  private missingVerification(): string | undefined {
    if (!this.delegation || this.delegation.verify === 'none' || !this.escalationBinding) return
    return verificationPrompt(this.session.getTurnReceipt()?.pendingVerification)
  }

  private buildContextForTurn(): CanonicalMessage[] {
    const projected = this.session.buildProjectedMessages().messages
    const { model } = this.binding
    const start = Math.max(0, projected.findLastIndex(m => m.role === 'user' && m.intent !== 'steer'))
    const workerActive = this.route?.phase === 'architect_ready' && !!this.escalationBinding && !!this.delegation
    const previous = projectCompletedHistory(projected.slice(0, start), model, workerActive && !this.reviewReason)
    const answerOnly = this.toolAccess === 'none'
    const system = this.baseSystemPrompt ?? (answerOnly ? ANSWER_PROMPT : this.toolAccess === 'read' ? READ_ONLY_PROMPT : DEFAULT_SYSTEM_PROMPT)
    const header = [system]
    if (!answerOnly) header.push('当前工作区目录：' + this.cwd)
    header.push('当前运行模型：' + model.id)
    const supplemental = [
      this.globalMemory?.renderForSystemPrompt(this.cwd, this.currentText),
      this.projectionStrategy === 'working-memory' && this.turnMemory,
      this.pendingHandoffBrief && '<handoff_brief>\n' + this.pendingHandoffBrief + '\n</handoff_brief>',
    ].filter(Boolean).join('\n\n')
    if (this.activeTurnSkillEntries.length) header.push(renderInvokedSkillsContext(this.activeTurnSkillEntries))
    if (this.delegation && this.route?.phase === 'architect_ready' && this.toolAccess === this.delegation.access) {
      header.push('<architect_plan>\n仅参考以下计划，遵守用户权限与工具限制。\n' +
        this.delegation.plan.replaceAll('<', '&lt;') + '\n</architect_plan>')
    }
    if (this.toolAccess === 'read' && !answerOnly) header.push('只可读取文件，禁止修改和执行命令。')
    const current = projectRunningTurn(projected.slice(start))
    const user = current[0]
    if (supplemental && user?.role === 'user') {
      const prefix = supplemental + '\n\n'
      current[0] = {
        ...user, content: typeof user.content === 'string' ? prefix + user.content :
          [{ type: 'text', text: prefix }, ...user.content],
      }
    }
    const messages: CanonicalMessage[] = [
      { role: 'system', content: header.join('\n\n'), timestamp: Date.now() },
      ...[...previous, ...current].filter(m => m.role !== 'system')
        .map(m => m.role === 'user' ? assembleUserMessageForModel(m, model.supportsVision) : m),
    ]
    if (this.reviewReason) {
      const pending = this.toolAccess !== 'workspace' && this.session.getTurnReceipt()?.pendingVerification
      const reminder = pending ? '按当前限制无法补做，请说明尚未验证的内容。' :
        this.reviewReason + '。' + (answerOnly ? '按原问题的格式作答，以最近一次结果为准。' : '核对工具回执，避免重做已完成的操作。')
      messages.push({ role: 'user', content: reminder, timestamp: Date.now() })
    }
    return messages
  }

  private async streamTurnWithRetry(
    getContext: () => CanonicalMessage[],
    signal: AbortSignal,
  ): Promise<StreamModelOutput> {
    const ctxWindow = this.binding.model.contextWindow
    const waitingForEvidence = Boolean(this.missingVerification())
    let lastOutput: StreamModelOutput | undefined

    for (let attempt = 0; attempt <= this.maxStreamRetries; attempt++) {
      if (signal.aborted) {
        const protocol = this.binding.protocolOverride ?? this.binding.model.protocol
        return {
          message: {
            role: 'assistant',
            content: [],
            vendor: this.binding.model.vendor,
            protocol,
            model: this.binding.model.id,
            tokenId: this.binding.token.id,
            tokenLabel: this.binding.token.label,
            thinkingLevel: this.binding.thinkingLevel,
            usage: emptyUsage(),
            stopReason: 'aborted',
            timestamp: Date.now(),
          },
          metrics: {
            httpStatus: 0,
            ttftMs: null,
            totalMs: 0,
            endpoint: '',
            protocol,
          },
        }
      }

      const messages = getContext()
      let output: StreamModelOutput
      try {
        output = await streamModel({
          binding: this.binding,
          messages,
          tools: this.tools.filter(tool => permitsTool(this.toolAccess, tool.name)),
          signal,
          promptCacheKey: `yituo-work:${this.session.header.id}`,
          enablePromptCache: true,
          fetchImpl: this.fetchImpl,
          onDelta: (delta) => {
            if (delta.type === 'text_delta' && delta.text && !waitingForEvidence) {
              this.emit({ type: 'message_delta', kind: 'text', delta: delta.text })
            } else if (delta.type === 'thinking_delta' && delta.text) {
              this.emit({ type: 'message_delta', kind: 'thinking', delta: delta.text })
            }
          },
        })
      } catch (err) {
        const protocol = this.binding.protocolOverride ?? this.binding.model.protocol
        const errMsg = err instanceof Error ? err.message : String(err)
        output = {
          message: {
            role: 'assistant',
            content: [],
            vendor: this.binding.model.vendor,
            protocol,
            model: this.binding.model.id,
            tokenId: this.binding.token.id,
            tokenLabel: this.binding.token.label,
            thinkingLevel: this.binding.thinkingLevel,
            usage: emptyUsage(),
            stopReason: signal.aborted ? 'aborted' : 'error',
            errorMessage: signal.aborted ? undefined : errMsg,
            timestamp: Date.now(),
          },
          metrics: {
            httpStatus: 0,
            ttftMs: null,
            totalMs: 0,
            endpoint: '',
            protocol,
          },
        }
      }

      this.onModelResult?.(this.binding.token.id, output)
      lastOutput = output
      if (signal.aborted || output.message.stopReason === 'aborted') {
        return output
      }
      if (output.message.stopReason !== 'error') {
        return output
      }
      if (output.message.errorMessage === EMPTY_MODEL_RESPONSE && attempt > 0) return output
      if (attempt >= this.maxStreamRetries || !isRetryableStreamFailure(output, ctxWindow) ||
        (waitingForEvidence && this.pendingToolAccess !== 'workspace')) {
        return output
      }

      const delayMs =
        output.metrics.retryAfterMs !== undefined && Number.isFinite(output.metrics.retryAfterMs)
          ? Math.min(Math.max(0, output.metrics.retryAfterMs), this.maxRetryDelayMs)
          : Math.min(this.retryBaseDelayMs * 2 ** attempt, this.maxRetryDelayMs)

      const slept = await this.sleepImpl(delayMs, signal)
      if (!slept || signal.aborted) {
        return {
          ...output,
          message: {
            ...output.message,
            stopReason: 'aborted',
            errorMessage: undefined,
          },
        }
      }
      if (waitingForEvidence && this.pendingToolAccess !== 'workspace') return output
      this.recordAuxiliaryCall('retry', output)
    }

    return lastOutput!
  }

  private recordAuxiliaryCall(kind: string, output: StreamModelOutput): void {
    const { vendor, model, tokenLabel, usage } = output.message
    this.session.appendUsage(kind, vendor, model, tokenLabel ?? this.binding.token.label, usage)
  }

  private drainSteerMessages(): number {
    let added = 0
    while (this.steerQueue.length > 0) {
      const nextText = this.steerQueue.shift()!
      this.recordUserMessage(nextText, undefined, undefined, 'steer')
      added++
    }
    return added
  }

  private async runLoop(
    initialMessagesAdded: number,
    pool: RoutingPool | undefined,
    prepare: (signal: AbortSignal) => Promise<void>,
  ): Promise<PromptRunSummary> {
    this.running = true
    this.abortController = new AbortController()
    const signal = this.abortController.signal
    const metrics: StreamModelMetrics[] = []
    let turns = 0
    let messagesAdded = initialMessagesAdded
    let pendingFollowUps: string[] = []
    let finalStopReason: StopReason = 'length'
    let overflowCompactedForCurrentTurn = false

    this.emit({
      type: 'agent_start',
      sessionId: this.session.header.id,
      model: this.binding.model.id,
      vendor: this.binding.model.vendor,
    })

    try {
      await prepare(signal)
      while (turns < this.maxTurns) {
        if (signal.aborted) {
          finalStopReason = 'aborted'
          break
        }

        // 轮次开始前检查是否触发自动客户端压缩
        messagesAdded += this.drainSteerMessages()
        if (this.toolAccess !== 'workspace' && this.missingVerification()) {
          await this.escalate('任务范围已收紧，主模型接手')
        }
        let contextMessages = this.buildContextForTurn()
        const estTokens = estimateMessagesTokens(contextMessages)
        const ctxWindow = this.binding.model.contextWindow
        if (ctxWindow > 0 && estTokens > ctxWindow * this.autoCompactRatio) {
          const compacted = await compactSessionClientPi({
            session: this.session, trigger: 'automatic',
            keepRecentTokens: Math.floor(this.binding.model.contextWindow * 0.25),
            summarizerBinding: this.summarizerBinding,
            fetchImpl: this.fetchImpl,
            signal,
          })
          if (compacted) {
            this.emit({
              type: 'compaction_completed',
              tokensBefore: compacted.tokensBefore,
              tokensAfter: compacted.tokensAfter,
              summarizedCount: compacted.summarizedCount,
              keptFromEntryId: compacted.firstKeptEntryId,
              summaryPreview: compacted.summary.slice(0, 160),
            })
            contextMessages = this.buildContextForTurn()
          }
        }

        if (signal.aborted) {
          finalStopReason = 'aborted'
          break
        }
        const turnIndex = turns
        turns++

        this.emit({
          type: 'turn_start',
          turnIndex,
          model: this.binding.model.id,
          vendor: this.binding.model.vendor,
          tokenLabel: this.binding.token.label,
          tokenId: this.binding.token.id,
          thinkingLevel: this.binding.thinkingLevel,
        })
        this.emit({
          type: 'message_start',
          role: 'assistant',
          model: this.binding.model.id,
          vendor: this.binding.model.vendor,
        })

        const streamOutput = await this.streamTurnWithRetry(() => {
          if (this.steerQueue.length) {
            messagesAdded += this.drainSteerMessages()
            contextMessages = this.buildContextForTurn()
          }
          return contextMessages
        }, signal)

        metrics.push(streamOutput.metrics)
        const assistantMsg = streamOutput.message
        if (!signal.aborted && assistantMsg.stopReason !== 'error' && assistantMsg.stopReason !== 'aborted') {
          this.pendingHandoffBrief = null
          this.reviewReason = undefined
        }

        // 上下文超限自愈：仅允许针对同一轮次自动客户端压缩并续跑重试 1 次（防死循环）
        if (
          !signal.aborted &&
          isContextOverflowOutput(streamOutput, ctxWindow) &&
          !overflowCompactedForCurrentTurn
        ) {
          overflowCompactedForCurrentTurn = true
          const compacted = await compactSessionClientPi({
            session: this.session, trigger: 'automatic',
            keepRecentTokens: Math.max(1000, Math.floor(ctxWindow * 0.2)),
            summarizerBinding: this.summarizerBinding,
            fetchImpl: this.fetchImpl,
            signal,
          })
          if (compacted && !signal.aborted) {
            this.emit({
              type: 'compaction_completed',
              tokensBefore: compacted.tokensBefore,
              tokensAfter: compacted.tokensAfter,
              summarizedCount: compacted.summarizedCount,
              keptFromEntryId: compacted.firstKeptEntryId,
              summaryPreview: compacted.summary.slice(0, 160),
            })
            this.recordAuxiliaryCall('overflow', streamOutput)
            turns--
            continue
          }
        }

        const toolCalls = assistantMsg.content.filter((b): b is ToolCallBlock => b.type === 'toolCall')
        if (!signal.aborted && this.escalationBinding && turns < this.maxTurns && assistantMsg.stopReason !== 'aborted') {
          const reason = assistantMsg.stopReason === 'error' ? '执行模型请求失败' :
            !toolCalls.length ? this.missingVerification() : undefined
          if (reason) {
            this.recordAuxiliaryCall('worker', streamOutput)
            this.emit({ type: 'turn_end', turnIndex, message: assistantMsg, toolResults: [] })
            await this.escalate(reason)
            continue
          }
        }

        this.session.appendMessage(assistantMsg)
        messagesAdded++
        this.emit({ type: 'message_end', message: assistantMsg })

        if (assistantMsg.stopReason === 'error') {
          finalStopReason = 'error'
          this.emit({ type: 'error', message: assistantMsg.errorMessage || '模型请求失败' })
          this.emit({ type: 'turn_end', turnIndex, message: assistantMsg, toolResults: [] })
          break
        }

        if (assistantMsg.stopReason === 'aborted' || signal.aborted) {
          finalStopReason = 'aborted'
          this.emit({ type: 'turn_end', turnIndex, message: assistantMsg, toolResults: [] })
          break
        }

        // 本轮模型调用成功，重置溢出自愈锁
        overflowCompactedForCurrentTurn = false

        if (toolCalls.length === 0) {
          this.workingMemory = updateWorkingMemoryFromTurn(this.workingMemory, { assistant: assistantMsg })
          this.session.appendWorkingMemory(this.workingMemory)
          this.emit({ type: 'working_memory_updated', memory: this.workingMemory })
          this.emit({ type: 'turn_end', turnIndex, message: assistantMsg, toolResults: [] })

          // 若运行中收到高优先级 steer 或 follow-up 追问，无缝衔接下一轮
          if (!signal.aborted && this.steerQueue.length > 0) {
            messagesAdded += this.drainSteerMessages()
            continue
          }
          if (!signal.aborted && this.followUpQueue.length > 0 && turns < this.maxTurns) {
            const nextFollowUp = this.followUpQueue.shift()!
            this.session.appendRunEnd(assistantMsg.stopReason)
            this.resetTask()
            await this.startTask(nextFollowUp, signal, pool)
            messagesAdded++
            continue
          }

          finalStopReason = assistantMsg.stopReason
          break
        }

        // 串行执行工具批次（保证文件 edit 顺序一致且每步可即时响应 abort 或 steer 插队）
        const toolResults: ToolResultMessage[] = []
        for (const tc of toolCalls) {
          const skip = signal.aborted || (toolResults.length > 0 && this.steerQueue.length > 0)
          const tr: ToolResultMessage = skip ? {
            role: 'toolResult', toolCallId: tc.id, toolName: tc.name, isError: true, timestamp: Date.now(),
            content: [{ type: 'text', text: signal.aborted ? '已停止，未执行' : '已跳过工具执行：收到新的高优先级插队指令。' }],
          } : await this.executeSingleTool(tc, signal)
          this.session.appendMessage(tr)
          messagesAdded++
          toolResults.push(tr)
          this.emit({ type: 'message_start', role: 'toolResult' })
          this.emit({ type: 'message_end', message: tr })
          if (tr.details?.denied) this.abort()
        }

        this.workingMemory = updateWorkingMemoryFromTurn(this.workingMemory, {
          assistant: assistantMsg,
          toolResults,
        })
        this.session.appendWorkingMemory(this.workingMemory)
        this.emit({ type: 'working_memory_updated', memory: this.workingMemory })
        this.emit({ type: 'turn_end', turnIndex, message: assistantMsg, toolResults })

        if (signal.aborted) {
          finalStopReason = 'aborted'
          break
        }

        const hadToolErrors = toolResults.length > 0 && toolResults.every(r => r.isError)
        this.consecutiveToolErrorTurns = hadToolErrors ? this.consecutiveToolErrorTurns + 1 : 0
        if (this.escalationBinding && turns < this.maxTurns) {
          this.workerTurns++
          if (this.consecutiveToolErrorTurns >= 2) await this.escalate('工具连续失败，主模型接手')
          else if (this.delegation && this.workerTurns >= this.delegation.maxTurns) await this.escalate('已达委派轮数，主模型接手')
        }

        if (this.steerQueue.length > 0) {
          messagesAdded += this.drainSteerMessages()
        }
      }
    } catch (error) {
      finalStopReason = signal.aborted ? 'aborted' : 'error'
      if (!signal.aborted) throw error
    } finally {
      try {
        messagesAdded += this.drainSteerMessages()
        this.session.appendRunEnd(finalStopReason)
      } catch {
        finalStopReason = 'error'
        this.emit({ type: 'error', message: '无法保存任务状态' })
      } finally {
        this.running = false
        this.abortController = undefined
        pendingFollowUps = this.followUpQueue.splice(0)
        this.clearQueues()
        this.resetTask()
      }
      this.emit({
        type: 'agent_end',
        sessionId: this.session.header.id,
        stopReason: finalStopReason,
        receipt: this.session.getTurnReceipt(),
        messagesAdded,
        ...(pendingFollowUps.length ? { pendingFollowUps: [...pendingFollowUps] } : {}),
      })
    }

    return {
      stopReason: finalStopReason,
      turns,
      messagesAdded,
      metrics,
      ...(pendingFollowUps.length ? { pendingFollowUps } : {}),
      workingMemory: this.workingMemory,
    }
  }

  private async executeSingleTool(tc: ToolCallBlock, signal: AbortSignal): Promise<ToolResultMessage> {
    const startedAt = performance.now()
    this.emit({
      type: 'tool_execution_start',
      toolCallId: tc.id,
      toolName: tc.name,
      args: tc.arguments,
    })

    const access = this.pendingToolAccess
    const restricted = !permitsTool(access, tc.name)
    const tool = restricted ? undefined : this.toolsByName.get(tc.name)
    if (!tool) {
      const durationMs = Math.round(performance.now() - startedAt)
      this.emit({
        type: 'tool_execution_end',
        toolCallId: tc.id,
        toolName: tc.name,
        isError: true,
        durationMs,
      })
      return {
        role: 'toolResult',
        toolCallId: tc.id,
        toolName: tc.name,
        content: [{ type: 'text', text: access === 'none' ? '任务已禁用工具' : restricted ? '任务只允许读取文件' : `未知工具：${tc.name}` }],
        isError: true,
        timestamp: Date.now(),
      }
    }

    // 审批检查
    const approvalCheck = evaluateToolApproval(this.approvalMode, tc.name, tc.arguments, this.cwd)
    const scope = tc.name === 'bash' ? 'bash:' + String(tc.arguments.command ?? '') : tc.name
    const clearFile = tc.name === 'write' && tc.arguments.content === ''
    if (!signal.aborted && approvalCheck.needsApproval &&
      (approvalCheck.outsideWorkspace || clearFile || !this.sessionApprovedTools.has(scope))) {
      if (!this.requestApproval) {
        const durationMs = Math.round(performance.now() - startedAt)
        this.emit({
          type: 'tool_execution_end',
          toolCallId: tc.id,
          toolName: tc.name,
          isError: true,
          durationMs,
        })
        return {
          role: 'toolResult',
          toolCallId: tc.id,
          toolName: tc.name,
          content: [{ type: 'text', text: `操作需要人工审批（${approvalCheck.reason}），当前无审批通道已拒绝` }],
          isError: true,
          timestamp: Date.now(),
        }
      }
      let cancel!: () => void
      const cancelled = new Promise<'deny'>(resolve => { cancel = () => resolve('deny') })
      signal.addEventListener('abort', cancel, { once: true })
      const edits = tc.name === 'edit' ? parseEditItems(tc.arguments) : undefined
      const approval = this.requestApproval({
        edits: Array.isArray(edits) ? edits : undefined,
        toolCallId: tc.id,
        toolName: tc.name,
        args: tc.arguments,
        reason: approvalCheck.reason,
        outsideWorkspace: approvalCheck.outsideWorkspace,
      }, signal)
      const decision = await Promise.race([approval, cancelled]).finally(() => signal.removeEventListener('abort', cancel))
      const permitted = permitsTool(this.pendingToolAccess, tc.name)
      if (permitted && decision === 'allow-session' && !signal.aborted && !approvalCheck.outsideWorkspace && !clearFile) {
        this.sessionApprovedTools.add(scope)
      }
      if (!permitted || (decision !== 'allow-once' && decision !== 'allow-session') || signal.aborted) {
        const durationMs = Math.round(performance.now() - startedAt)
        this.emit({
          type: 'tool_execution_end',
          toolCallId: tc.id,
          toolName: tc.name,
          isError: true,
          durationMs,
        })
        return {
          role: 'toolResult',
          toolCallId: tc.id,
          toolName: tc.name,
          content: [{ type: 'text', text: signal.aborted ? '已停止，未执行' : decision === 'deny'
            ? `用户拒绝执行 ${tc.name}（${approvalCheck.reason}）` : '任务权限已变更，未执行' }],
          details: { denied: decision === 'deny' || signal.aborted },
          isError: true,
          timestamp: Date.now(),
        }
      }
    }

    try {
      signal.throwIfAborted()
      const execResult = await tool.execute(tc.id, tc.arguments, {
        cwd: this.cwd,
        artifactDir: this.artifactDir,
        signal,
        onUpdate: (chunk) => {
          this.emit({
            type: 'tool_execution_update',
            toolCallId: tc.id,
            toolName: tc.name,
            chunk,
          })
        },
      })
      const durationMs = Math.round(performance.now() - startedAt)
      this.emit({
        type: 'tool_execution_end',
        toolCallId: tc.id,
        toolName: tc.name,
        isError: Boolean(execResult.isError),
        durationMs,
        details: execResult.details,
      })
      return {
        role: 'toolResult',
        toolCallId: tc.id,
        toolName: tc.name,
        content: execResult.content,
        isError: Boolean(execResult.isError),
        details: execResult.details,
        timestamp: Date.now(),
      }
    } catch (err) {
      const durationMs = Math.round(performance.now() - startedAt)
      const msg = err instanceof Error ? err.message : String(err)
      this.emit({
        type: 'tool_execution_end',
        toolCallId: tc.id,
        toolName: tc.name,
        isError: true,
        durationMs,
      })
      return {
        role: 'toolResult',
        toolCallId: tc.id,
        toolName: tc.name,
        content: [{ type: 'text', text: `工具执行异常：${msg}` }],
        isError: true,
        timestamp: Date.now(),
      }
    }
  }
}
