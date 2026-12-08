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
import { generateArchitectPlan } from './router'
import { renderInvokedSkillsContext, toSkillInvocationRef } from './skills'
import {
  createEmptyWorkingMemory,
  GlobalMemoryStore,
  renderWorkingMemoryBlock,
  updateWorkingMemoryFromTurn,
} from './memory'
import { streamModel, type StreamModelMetrics, type StreamModelOutput } from './providers'
import { SessionStore } from './session'
import { createCoreTools, evaluateToolApproval } from './tools'
import { mapWireProtocolToPiApi } from './transform'
import {
  emptyUsage,
  estimateMessagesTokens,
  type ActiveModelBinding,
  type AgentEvent,
  type AttachmentRef,
  type CanonicalMessage,
  type ProjectionStrategy,
  type RouteDecision,
  type SkillEntry,
  type SkillInvocationRef,
  type StopReason,
  type TextBlock,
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
  requestApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>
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
}

export interface PromptRunSummary {
  stopReason: StopReason
  turns: number
  messagesAdded: number
  metrics: StreamModelMetrics[]
  workingMemory: WorkingMemory
}

const DEFAULT_SYSTEM_PROMPT = `你是易拓·Work 的本地编码助手。请严格遵循：
1. 动手修改前先用 read / bash 核实真实文件内容与单测现状，不做无依据猜测。
2. 修改代码优先使用 edit 做最小精确替换；仅在新建文件或整文件重写时使用 write。
3. 每次关键改动后运行目标测试验证，若失败继续定位直到验证通过。
4. 若回复中拍板了架构/修复方案，可用「决定：...」或「根因：...」简要记录，便于跨模型接力。`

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
  return TRANSIENT_STREAM_ERROR_RE.test(errText)
}

export class AgentEngine {
  readonly session: SessionStore
  private binding: ActiveModelBinding
  private readonly cwd: string
  private readonly artifactDir: string
  private readonly baseSystemPrompt: string
  private readonly tools: ToolDefinition[]
  private readonly toolsByName: Map<string, ToolDefinition>
  private readonly globalMemory?: GlobalMemoryStore
  private projectionStrategy: ProjectionStrategy
  private approvalMode: ToolApprovalMode
  private readonly requestApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>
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
  private activeArchitectPlan: string | null = null
  private escalationBinding: ActiveModelBinding | null = null
  private escalatedThisRun = false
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
    this.baseSystemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT
    this.tools = options.tools ?? createCoreTools()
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
    this.clearQueues()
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
    const prev = this.binding
    const isVendorChanged = prev.model.vendor !== next.model.vendor || prev.model.id !== next.model.id
    const projected = this.session.buildProjectedMessages().messages
    const coldCacheEstimatedTokens = isVendorChanged ? estimateMessagesTokens(projected) : 0

    this.binding = next
    this.session.appendModelChange(next.model.vendor, next.model.id, next.token.id, next.token.label)

    let handoffGenerated = false
    if (isVendorChanged && this.projectionStrategy === 'handoff-brief' && projected.length > 0) {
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
    const recentPreview = history
      .slice(-10)
      .map((m) => {
        if (m.role === 'user') {
          const baseText = typeof m.content === 'string' ? m.content : '[multimodal]'
          const attNote = m.attachments?.length ? ` [附件: ${m.attachments.map((a) => a.name).join(', ')}]` : ''
          return `USER: ${baseText}${attNote}`
        }
        if (m.role === 'assistant') {
          const text = m.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join(' ')
          const tools = m.content
            .filter((b): b is ToolCallBlock => b.type === 'toolCall')
            .map((b) => `${b.name}(${JSON.stringify(b.arguments).slice(0, 100)})`)
          return `ASSISTANT(${m.model}): ${text.slice(0, 260)} ${tools.length ? `TOOLS:[${tools.join(', ')}]` : ''}`
        }
        if (m.role === 'toolResult') {
          const t = m.content.map((b) => (b.type === 'text' ? b.text : '')).join(' ')
          return `TOOL(${m.toolName}, err=${m.isError}): ${t.slice(0, 200)}`
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')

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
      fetchImpl: this.fetchImpl,
    })

    const brief = out.message.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()

    if (out.message.stopReason !== 'error' && brief) {
      this.session.appendUsage('handoff_brief', binding.model.vendor, binding.model.id, binding.token.label, out.message.usage)
      return brief
    }
    return renderWorkingMemoryBlock(this.workingMemory)
  }

  private recordUserMessage(
    userText: string,
    attachments?: AttachmentRef[],
    invokedSkills?: SkillInvocationRef[],
  ): CanonicalMessage {
    const normalizedAttachments = attachments && attachments.length > 0 ? [...attachments] : undefined
    const normalizedSkills = invokedSkills && invokedSkills.length > 0 ? [...invokedSkills] : undefined
    const userMessage: UserMessage = {
      role: 'user',
      content: userText,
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

    if (this.globalMemory) {
      this.globalMemory.extractFromMessages([userMessage], this.cwd, this.session.header.id)
    }
    return userMessage
  }

  /** 发送新用户指令并执行完整代理循环，直到模型不再调用工具（且无排队追问）或被中止 */
  async prompt(
    userText: string,
    attachments?: AttachmentRef[],
    options?: {
      skillEntries?: SkillEntry[]
      invokedSkills?: SkillInvocationRef[]
      routeDecision?: RouteDecision
      architectBinding?: ActiveModelBinding
      escalationBinding?: ActiveModelBinding
    },
  ): Promise<PromptRunSummary> {
    if (this.running) {
      throw new Error('当前会话正在运行中，请先等待完成或点击停止')
    }
    const entries = options?.skillEntries?.filter((s) => s.enabled && s.body.trim().length > 0) ?? []
    const refs =
      options?.invokedSkills && options.invokedSkills.length > 0
        ? options.invokedSkills
        : entries.map((e) => toSkillInvocationRef(e, 'manual'))
    this.activeTurnSkillEntries = entries
    this.activeArchitectPlan = null
    this.escalationBinding = options?.escalationBinding ?? null
    this.escalatedThisRun = false
    this.consecutiveToolErrorTurns = 0
    this.recordUserMessage(userText, attachments, refs)

    // v1.1 Architect-Editor 分层接力：复杂任务先唤醒多令牌池选出的「大脑」执行 1 轮极简定盘，再交由执行模型落地
    const rd = options?.routeDecision
    if (rd && rd.mode !== 'manual') {
      this.emit({
        type: 'route_decision',
        phase: rd.useArchitectHandoff && options?.architectBinding ? 'architect_planning' : 'dispatched',
        mode: rd.mode,
        strategy: rd.strategy,
        modelId: this.binding.model.id,
        tokenLabel: this.binding.token.label,
        thinkingLevel: this.binding.thinkingLevel,
        tier: rd.tier,
        reason: rd.reason,
        estimatedSavingsPct: rd.estimatedSavingsPct,
        architectModelId: options?.architectBinding?.model.id,
      })
    }

    if (
      rd?.useArchitectHandoff &&
      options?.architectBinding &&
      options.architectBinding.model.id !== this.binding.model.id
    ) {
      const planRes = await generateArchitectPlan({
        architectBinding: options.architectBinding,
        userText,
        workingMemoryBlock: this.workingMemory.goal ? renderWorkingMemoryBlock(this.workingMemory) : undefined,
        cwd: this.cwd,
        fetchImpl: this.fetchImpl,
      })
      if (planRes?.plan) {
        this.activeArchitectPlan = planRes.plan
        this.session.appendUsage(
          'architect_plan',
          options.architectBinding.model.vendor,
          options.architectBinding.model.id,
          options.architectBinding.token.label,
          {
            inputTokens: planRes.usage.inputTokens,
            outputTokens: planRes.usage.outputTokens,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: planRes.usage.totalTokens,
          },
        )
        this.emit({
          type: 'route_decision',
          phase: 'architect_ready',
          mode: rd.mode,
          strategy: rd.strategy,
          modelId: this.binding.model.id,
          tokenLabel: this.binding.token.label,
          thinkingLevel: this.binding.thinkingLevel,
          tier: rd.tier,
          reason: rd.reason,
          estimatedSavingsPct: rd.estimatedSavingsPct,
          architectModelId: options.architectBinding.model.id,
          planPreview: planRes.plan.slice(0, 220),
        })
      }
    }

    return this.runLoop(1)
  }

  /** 在崩溃恢复或中止切模型后直接续跑（不重复写入用户消息） */
  async continueRun(): Promise<PromptRunSummary> {
    if (this.running) {
      throw new Error('当前会话正在运行中')
    }
    return this.runLoop(0)
  }

  private buildContextForTurn(): CanonicalMessage[] {
    const projected = this.session.buildProjectedMessages().messages
    const systemSections: string[] = [
      this.baseSystemPrompt,
      `当前工作区目录：${this.cwd}`,
      `当前运行模型：${this.binding.model.id}`,
    ]

    const globalBlock = this.globalMemory?.renderForSystemPrompt(this.cwd)
    if (globalBlock) systemSections.push(globalBlock)

    if (this.projectionStrategy === 'working-memory' && this.workingMemory.goal) {
      systemSections.push(renderWorkingMemoryBlock(this.workingMemory))
    }

    if (this.activeTurnSkillEntries.length > 0) {
      const skillsBlock = renderInvokedSkillsContext(this.activeTurnSkillEntries)
      if (skillsBlock) systemSections.push(skillsBlock)
    }

    if (this.activeArchitectPlan) {
      systemSections.push(
        `<architect_plan>\n以下是本轮「规划大脑」预先定盘的执行蓝图，请严格围绕该边界读写文件并完成验证：\n\n${this.activeArchitectPlan}\n</architect_plan>`,
      )
    }

    const supportsVision = this.binding.model.supportsVision
    const assembledHistory: CanonicalMessage[] = projected
      .filter((m) => m.role !== 'system')
      .map((m) => (m.role === 'user' ? assembleUserMessageForModel(m, supportsVision) : m))

    const messages: CanonicalMessage[] = [
      {
        role: 'system',
        content: systemSections.join('\n\n'),
        timestamp: Date.now(),
      },
      ...assembledHistory,
    ]

    if (this.projectionStrategy === 'handoff-brief' && this.pendingHandoffBrief) {
      messages.push({
        role: 'system',
        content: `<handoff_brief>\n${this.pendingHandoffBrief}\n</handoff_brief>`,
        timestamp: Date.now(),
      })
    }

    return messages
  }

  private async streamTurnWithRetry(
    contextMessages: CanonicalMessage[],
    signal: AbortSignal,
  ): Promise<StreamModelOutput> {
    const ctxWindow = this.binding.model.contextWindow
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

      let output: StreamModelOutput
      try {
        output = await streamModel({
          binding: this.binding,
          messages: contextMessages,
          tools: this.tools,
          signal,
          promptCacheKey: `yituo-work:${this.session.header.id}`,
          enablePromptCache: true,
          fetchImpl: this.fetchImpl,
          onDelta: (delta) => {
            if (delta.type === 'text_delta' && delta.text) {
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

      lastOutput = output
      if (signal.aborted || output.message.stopReason === 'aborted') {
        return output
      }
      if (output.message.stopReason !== 'error') {
        return output
      }
      if (attempt >= this.maxStreamRetries || !isRetryableStreamFailure(output, ctxWindow)) {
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
    }

    return lastOutput!
  }

  private drainSteerMessages(): number {
    let added = 0
    while (this.steerQueue.length > 0) {
      const nextText = this.steerQueue.shift()!
      this.recordUserMessage(nextText)
      added++
    }
    return added
  }

  private async runLoop(initialMessagesAdded: number): Promise<PromptRunSummary> {
    this.running = true
    this.abortController = new AbortController()
    const signal = this.abortController.signal
    const metrics: StreamModelMetrics[] = []
    let turns = 0
    let messagesAdded = initialMessagesAdded
    let finalStopReason: StopReason = 'stop'
    let overflowCompactedForCurrentTurn = false

    this.emit({
      type: 'agent_start',
      sessionId: this.session.header.id,
      model: this.binding.model.id,
      vendor: this.binding.model.vendor,
    })

    try {
      while (turns < this.maxTurns) {
        if (signal.aborted) {
          finalStopReason = 'aborted'
          break
        }

        // 轮次开始前检查是否触发自动客户端压缩
        let contextMessages = this.buildContextForTurn()
        const estTokens = estimateMessagesTokens(contextMessages)
        const ctxWindow = this.binding.model.contextWindow
        if (ctxWindow > 0 && estTokens > ctxWindow * this.autoCompactRatio) {
          const compacted = await compactSessionClientPi({
            session: this.session,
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

        const turnIndex = turns
        turns++

        this.emit({
          type: 'turn_start',
          turnIndex,
          model: this.binding.model.id,
          vendor: this.binding.model.vendor,
          tokenLabel: this.binding.token.label,
        })
        this.emit({
          type: 'message_start',
          role: 'assistant',
          model: this.binding.model.id,
          vendor: this.binding.model.vendor,
        })

        const streamOutput = await this.streamTurnWithRetry(contextMessages, signal)

        // 消耗一次性 handoff brief
        this.pendingHandoffBrief = null

        metrics.push(streamOutput.metrics)
        const assistantMsg = streamOutput.message

        // 上下文超限自愈：仅允许针对同一轮次自动客户端压缩并续跑重试 1 次（防死循环）
        if (
          !signal.aborted &&
          isContextOverflowOutput(streamOutput, ctxWindow) &&
          !overflowCompactedForCurrentTurn
        ) {
          overflowCompactedForCurrentTurn = true
          const compacted = await compactSessionClientPi({
            session: this.session,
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
            turns--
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

        const toolCalls = assistantMsg.content.filter((b): b is ToolCallBlock => b.type === 'toolCall')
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
          if (!signal.aborted && this.followUpQueue.length > 0) {
            const nextFollowUp = this.followUpQueue.shift()!
            this.recordUserMessage(nextFollowUp)
            messagesAdded++
            continue
          }

          finalStopReason = assistantMsg.stopReason
          break
        }

        // 串行执行工具批次（保证文件 edit 顺序一致且每步可即时响应 abort 或 steer 插队）
        const toolResults: ToolResultMessage[] = []
        let steeredMidBatch = false
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i]!
          if (signal.aborted) {
            finalStopReason = 'aborted'
            break
          }
          const tr = await this.executeSingleTool(tc, signal)
          this.session.appendMessage(tr)
          messagesAdded++
          toolResults.push(tr)
          this.emit({ type: 'message_start', role: 'toolResult' })
          this.emit({ type: 'message_end', message: tr })

          if (!signal.aborted && this.steerQueue.length > 0 && i < toolCalls.length - 1) {
            steeredMidBatch = true
            // 为同批次中未执行的剩余工具调用补齐跳过结果，严格保持 toolCall/toolResult 配对不变量
            for (let j = i + 1; j < toolCalls.length; j++) {
              const skippedTc = toolCalls[j]!
              const skippedTr: ToolResultMessage = {
                role: 'toolResult',
                toolCallId: skippedTc.id,
                toolName: skippedTc.name,
                content: [{ type: 'text', text: '已跳过工具执行：收到新的高优先级插队指令。' }],
                isError: true,
                timestamp: Date.now(),
              }
              this.session.appendMessage(skippedTr)
              messagesAdded++
              toolResults.push(skippedTr)
              this.emit({ type: 'message_start', role: 'toolResult' })
              this.emit({ type: 'message_end', message: skippedTr })
            }
            break
          }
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

        // L2 Cascade Escalation：执行模型连续 2 轮工具全败时，自动升档接力给大脑模型（最多 1 次，防死循环）
        const hadToolErrors = toolResults.length > 0 && toolResults.every((r) => r.isError)
        this.consecutiveToolErrorTurns = hadToolErrors ? this.consecutiveToolErrorTurns + 1 : 0
        if (
          !signal.aborted &&
          this.consecutiveToolErrorTurns >= 2 &&
          !this.escalatedThisRun &&
          this.escalationBinding &&
          this.escalationBinding.model.id !== this.binding.model.id
        ) {
          this.escalatedThisRun = true
          this.consecutiveToolErrorTurns = 0
          await this.switchModel(this.escalationBinding)
          this.emit({
            type: 'route_decision',
            phase: 'escalated',
            mode: 'auto',
            strategy: 'l2-escalation',
            modelId: this.binding.model.id,
            tokenLabel: this.binding.token.label,
            thinkingLevel: this.binding.thinkingLevel,
            tier: 'brain',
            reason: '连续报错 · 自动升档大脑',
          })
        }

        if (steeredMidBatch || this.steerQueue.length > 0) {
          messagesAdded += this.drainSteerMessages()
        }
      }
    } finally {
      this.running = false
      this.abortController = undefined
      this.activeTurnSkillEntries = []
      this.activeArchitectPlan = null
      this.escalationBinding = null
      this.emit({
        type: 'agent_end',
        sessionId: this.session.header.id,
        stopReason: finalStopReason,
        messagesAdded,
      })
    }

    return {
      stopReason: finalStopReason,
      turns,
      messagesAdded,
      metrics,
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

    const tool = this.toolsByName.get(tc.name)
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
        content: [{ type: 'text', text: `未知工具：${tc.name}` }],
        isError: true,
        timestamp: Date.now(),
      }
    }

    // 审批检查
    const approvalCheck = evaluateToolApproval(this.approvalMode, tc.name, tc.arguments, this.cwd)
    if (approvalCheck.needsApproval && !this.sessionApprovedTools.has(tc.name)) {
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
      const decision = await this.requestApproval({
        toolCallId: tc.id,
        toolName: tc.name,
        args: tc.arguments,
        reason: approvalCheck.reason,
        outsideWorkspace: approvalCheck.outsideWorkspace,
      })
      if (decision === 'allow-session') {
        this.sessionApprovedTools.add(tc.name)
      } else if (decision === 'deny') {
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
          content: [{ type: 'text', text: `用户拒绝执行 ${tc.name}（${approvalCheck.reason}）` }],
          isError: true,
          timestamp: Date.now(),
        }
      }
    }

    try {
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
