/**
 * 长上下文压缩引擎：
 * 1. 纯客户端 Pi 风格结构化压缩（默认推荐，跨 Codex/Claude/DeepSeek 100% 透明兼容）：
 *    - 严格按 keepRecentTokens 反向找安全切点，绝不在 toolResult 处切断；
 *    - 累计追踪 readFiles / modifiedFiles；
 *    - 写入 append-only CompactionEntry，原始历史完整保留。
 * 2. Codex /v1/responses/compact 对照通道（用于 E3 实验对比不透明加密项跨模型切换时的兼容性）。
 */

import { streamModel } from './providers'
import type { CompactionEntry, SessionEntry, SessionMessageEntry, SessionStore } from './session'
import {
  estimateMessagesTokens,
  type ActiveModelBinding,
  type CanonicalMessage,
  type CompactionProgressPayload,
  type Usage,
} from './types'

export interface CutPointResult {
  firstKeptEntryId: string
  toSummarize: SessionMessageEntry[]
  keptEntries: SessionMessageEntry[]
  tokensBefore: number
  readFiles: string[]
  modifiedFiles: string[]
}

/** 反向扫描当前活跃路径，定位不切断 toolCall/toolResult 配对的安全压缩切点 */
export function findCompactionCutPoint(
  path: readonly SessionEntry[],
  keepRecentTokens = 20_000,
): CutPointResult | null {
  let startIdx = 0
  const prevReadFiles = new Set<string>()
  const prevModifiedFiles = new Set<string>()

  // 若历史上已有 compaction，从上次保留起点开始累计，避免丢失文件操作记录
  for (let i = path.length - 1; i >= 0; i--) {
    const entry = path[i]!
    if (entry.type === 'compaction') {
      for (const f of entry.readFiles) prevReadFiles.add(f)
      for (const f of entry.modifiedFiles) prevModifiedFiles.add(f)
      const keptIdx = path.findIndex((e) => e.id === entry.firstKeptEntryId)
      startIdx = keptIdx !== -1 && keptIdx < i ? keptIdx : i + 1
      break
    }
  }

  const msgEntries: SessionMessageEntry[] = []
  for (let i = startIdx; i < path.length; i++) {
    const entry = path[i]!
    if (entry.type === 'message' && entry.message.role !== 'system') {
      msgEntries.push(entry)
    }
  }

  if (msgEntries.length < 3) return null

  const tokensBefore = estimateMessagesTokens(msgEntries.map((e) => e.message))

  // 从尾部向前累加估算 tokens，仅允许在非 toolResult 处切断
  let acc = 0
  let cutIndex = 0
  for (let i = msgEntries.length - 1; i >= 0; i--) {
    const entry = msgEntries[i]!
    acc += estimateMessagesTokens([entry.message])
    if (acc >= keepRecentTokens && entry.message.role !== 'toolResult') {
      cutIndex = i
      break
    }
  }

  // 确保切点不会落在空摘要区或紧邻 toolResult 之前破坏配对
  if (cutIndex === 0) {
    // 若所有消息都在保留预算内，仍允许强制压前半段（手动 /compact 或 E3 压测）
    cutIndex = Math.max(1, Math.floor(msgEntries.length / 2))
    while (cutIndex < msgEntries.length && msgEntries[cutIndex]!.message.role === 'toolResult') {
      cutIndex++
    }
  }
  const keepUser = msgEntries.findLastIndex((entry, i) => i > 0 && i <= cutIndex && entry.message.role === 'user' && entry.message.intent !== 'steer')
  const nextUser = msgEntries.findIndex((entry, i) => i >= cutIndex && entry.message.role === 'user' && entry.message.intent !== 'steer')
  if (keepUser > 0) cutIndex = keepUser
  else if (nextUser > 0) cutIndex = nextUser
  if (cutIndex >= msgEntries.length) return null

  const toSummarize = msgEntries.slice(0, cutIndex)
  const keptEntries = msgEntries.slice(cutIndex)
  if (toSummarize.length === 0 || keptEntries.length === 0) return null

  for (const entry of toSummarize) {
    if (entry.message.role === 'toolResult' && !entry.message.isError) {
      const p = typeof entry.message.details?.path === 'string' ? entry.message.details.path : undefined
      if (!p || entry.message.details?.changed === false) continue
      if (entry.message.toolName === 'read') prevReadFiles.add(p)
      if (entry.message.toolName === 'write' || entry.message.toolName === 'edit') {
        prevModifiedFiles.add(p)
      }
    }
  }

  return {
    firstKeptEntryId: keptEntries[0]!.id,
    toSummarize,
    keptEntries,
    tokensBefore,
    readFiles: [...prevReadFiles],
    modifiedFiles: [...prevModifiedFiles],
  }
}

export function buildDeterministicSummary(cut: CutPointResult, previousSummary?: string): string {
  const userGoals: string[] = []
  const assistantNotes: string[] = []
  const toolEvents: string[] = []

  for (const entry of cut.toSummarize) {
    const msg = entry.message
    if (msg.role === 'user') {
      const txt = typeof msg.content === 'string'
        ? msg.content
        : msg.content.map((b) => (b.type === 'text' ? b.text : '[image]')).join(' ')
      if (txt.trim()) userGoals.push(txt.trim().slice(0, 180))
    } else if (msg.role === 'assistant') {
      const txt = msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join(' ')
      if (txt) assistantNotes.push(`[${msg.model}] ${txt.slice(0, 200)}`)
    } else if (msg.role === 'toolResult') {
      const preview = msg.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join(' ')
        .trim()
        .slice(0, 100)
      toolEvents.push(`${msg.toolName}(${msg.isError ? 'err' : 'ok'}): ${preview}`)
    }
  }

  const sections: string[] = []
  if (previousSummary) sections.push(`## 先前摘要\n${previousSummary.trim()}`)
  const goals = userGoals.length <= 5 ? userGoals : [userGoals[0]!, ...userGoals.slice(-4)]
  if (goals.length > 0) sections.push(`## 用户目标与约束\n${goals.map((g) => `- ${g}`).join('\n')}`)
  if (assistantNotes.length > 0) sections.push(`## 关键结论与进展\n${assistantNotes.slice(-6).map((n) => `- ${n}`).join('\n')}`)
  if (toolEvents.length > 0) sections.push(`## 工具执行记录\n${toolEvents.slice(-8).map((t) => `- ${t}`).join('\n')}`)
  return clipMiddle(sections.join('\n\n'), 4800, 0.3)
}

export const DEFAULT_COMPACTION_MAX_INPUT_CHARS = 48_000
const MAX_SINGLE_TOOL_RESULT_CHARS = 12_000
const MAX_SINGLE_TOOL_ARGS_CHARS = 4_000

function clipMiddle(text: string, maxChars: number, headRatio = 0.6): string {
  if (maxChars < 48) return text.slice(0, Math.max(0, maxChars))
  if (text.length <= maxChars) return text
  const headLen = Math.max(0, Math.floor(maxChars * headRatio))
  const tailLen = Math.max(0, maxChars - headLen - 40)
  const omitted = text.length - headLen - tailLen
  return `${text.slice(0, headLen)}\n[... 中间省略 ${omitted} 字符 ...]\n${text.slice(text.length - tailLen)}`
}

/**
 * 将待压缩区间 `cut.toSummarize` 完整序列化为高保真原始对话与工具输出文本（受 maxChars 上限约束），
 * 供便宜摘要模型（如 deepseek-v4.1-flash）直接读取，避免提前截短造成信息失真。
 */
export function serializeCompactionTranscript(
  cut: CutPointResult,
  previousSummary?: string,
  maxChars = DEFAULT_COMPACTION_MAX_INPUT_CHARS,
): string {
  const headerSections: string[] = []
  if (previousSummary?.trim()) {
    headerSections.push(`## 先前摘要\n${previousSummary.trim()}`)
  }
  if (cut.readFiles.length > 0 || cut.modifiedFiles.length > 0) {
    const fileLines: string[] = []
    if (cut.readFiles.length > 0) fileLines.push(`- 已读文件：${cut.readFiles.join(', ')}`)
    if (cut.modifiedFiles.length > 0) fileLines.push(`- 已改文件：${cut.modifiedFiles.join(', ')}`)
    headerSections.push(`## 累计文件清单\n${fileLines.join('\n')}`)
  }

  const turns: string[] = []
  for (let i = 0; i < cut.toSummarize.length; i++) {
    const msg = cut.toSummarize[i]!.message
    if (msg.role === 'user') {
      const txt = typeof msg.content === 'string'
        ? msg.content
        : msg.content.map((b) => (b.type === 'text' ? b.text : `[image:${b.mimeType}]`)).join('\n')
      if (txt.trim()) {
        turns.push(`[#${i + 1} USER]\n${txt.trim()}`)
      }
    } else if (msg.role === 'assistant') {
      const parts: string[] = []
      const textBody = msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join('\n')
      if (textBody) parts.push(textBody)

      for (const b of msg.content) {
        if (b.type === 'toolCall') {
          let serializedArgs = '{}'
          try {
            serializedArgs = JSON.stringify(b.arguments)
          } catch {
            serializedArgs = String(b.arguments)
          }
          if (serializedArgs.length > MAX_SINGLE_TOOL_ARGS_CHARS) {
            serializedArgs = clipMiddle(serializedArgs, MAX_SINGLE_TOOL_ARGS_CHARS, 0.7)
          }
          parts.push(`-> toolCall ${b.name}(${serializedArgs})`)
        }
      }
      if (parts.length > 0) {
        turns.push(`[#${i + 1} ASSISTANT (${msg.vendor}/${msg.model})]\n${parts.join('\n')}`)
      }
    } else if (msg.role === 'toolResult') {
      const rawOut = msg.content
        .map((b) => (b.type === 'text' ? b.text : `[image:${b.mimeType}]`))
        .join('\n')
        .trim()
      const boundedOut = clipMiddle(rawOut, MAX_SINGLE_TOOL_RESULT_CHARS, 0.55)
      const pathHint = typeof msg.details?.path === 'string' ? ` path=${msg.details.path}` : ''
      turns.push(`[#${i + 1} TOOL_RESULT ${msg.toolName}${pathHint} (${msg.isError ? 'error' : 'ok'})]\n${boundedOut || '(empty)'}`)
    }
  }

  const headerText = headerSections.length > 0 ? `${headerSections.join('\n\n')}\n\n` : ''
  const transcriptHeader = `## 待压缩原始对话记录（共 ${cut.toSummarize.length} 条）\n`
  const fullBody = turns.join('\n\n')
  const combined = `${headerText}${transcriptHeader}${fullBody}`
  if (combined.length <= maxChars) return combined

  const remainingForBody = maxChars - headerText.length - transcriptHeader.length
  if (remainingForBody < Math.min(2000, maxChars * 0.5)) {
    return clipMiddle(combined, maxChars, 0.35)
  }
  return `${headerText}${transcriptHeader}${clipMiddle(fullBody, remainingForBody, 0.35)}`
}

export interface ClientCompactOptions {
  session: SessionStore
  trigger?: 'manual' | 'automatic'
  keepRecentTokens?: number
  /** 可选：使用模型生成高质量摘要；未传或失败时降级走确定性结构化摘要 */
  summarizerBinding?: ActiveModelBinding
  /** 喂给摘要模型的原始对话序列化最大字符数（默认 48,000） */
  maxInputChars?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  /** 阶段进度与流式摘要预览回调（供桌面工作台实时呈现压缩过程） */
  onProgress?: (event: CompactionProgressPayload) => void
}

export interface ClientCompactResult {
  status: 'compacted' | 'noop' | 'cancelled'
  reason?: string
  entry: CompactionEntry | null
  tokensBefore?: number
  tokensAfter?: number
  summarizedCount?: number
  keptCount?: number
  summarySource?: 'llm' | 'deterministic'
  summaryModel?: string
}

/** 估算压缩完成后等效送入模型的上下文 token 数（摘要 + 保留区消息） */
function estimateTokensAfterCompaction(
  summary: string,
  cut: CutPointResult,
): number {
  const filesSection = [
    cut.readFiles.length ? `已读文件：${cut.readFiles.join(', ')}` : '',
    cut.modifiedFiles.length ? `已改文件：${cut.modifiedFiles.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n')

  const projected: CanonicalMessage[] = []
  if (summary.trim()) {
    projected.push({
      role: 'user',
      content: `[Earlier conversation summary]\n${summary}${filesSection ? `\n\n${filesSection}` : ''}`,
      timestamp: Date.now(),
    })
  }
  for (const entry of cut.keptEntries) {
    projected.push(entry.message)
  }
  return estimateMessagesTokens(projected)
}

/** 执行纯客户端 Pi 风格结构化压缩（带流式阶段进度、取消能力与压后精准计量） */
export async function compactSessionClientPiDetailed(
  options: ClientCompactOptions,
): Promise<ClientCompactResult> {
  const emitProgress = (payload: CompactionProgressPayload): void => {
    try {
      options.onProgress?.(payload)
    } catch {
      // 忽略进度回调异常，确保压缩主流程稳定
    }
  }

  emitProgress({ stage: 'scanning', message: '正在扫描上下文切点' })
  if (options.signal?.aborted) {
    emitProgress({ stage: 'cancelled', message: '已取消压缩' })
    return { status: 'cancelled', reason: '已取消压缩', entry: null }
  }

  const path = options.session.getPathToLeaf()
  const cut = findCompactionCutPoint(path, options.keepRecentTokens ?? 20_000)
  if (!cut) {
    const reason = '当前上下文较短，暂无需压缩'
    emitProgress({ stage: 'noop', message: reason })
    return { status: 'noop', reason, entry: null }
  }

  let previousSummary: string | undefined
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i]!.type === 'compaction') {
      previousSummary = (path[i] as CompactionEntry).summary
      break
    }
  }

  emitProgress({
    stage: 'summarizing',
    tokensBefore: cut.tokensBefore,
    summarizedCount: cut.toSummarize.length,
    keptCount: cut.keptEntries.length,
    modelId: options.summarizerBinding?.model.id,
    message: options.summarizerBinding
      ? `正在提炼 ${cut.toSummarize.length} 条早期上下文`
      : `正在整理 ${cut.toSummarize.length} 条早期上下文`,
  })

  let summary: string | undefined
  let summarySource: 'llm' | 'deterministic' = 'deterministic'
  let summaryModel: string | undefined
  let summaryUsage: Usage | undefined

  if (options.summarizerBinding) {
    const fullTranscript = serializeCompactionTranscript(
      cut,
      previousSummary,
      options.maxInputChars ?? DEFAULT_COMPACTION_MAX_INPUT_CHARS,
    )
    const promptMsgs: CanonicalMessage[] = [
      {
        role: 'system',
        content:
          '你是编码工作台的上下文压缩器。请将历史对话浓缩为结构化中文摘要，严格包含四节：## 目标、## 已拍板决策、## 已改动与已读文件、## 当前进度与未解问题。保留全部精确文件路径、函数名、报错关键词与约束，严禁虚构。',
        timestamp: Date.now(),
      },
      {
        role: 'user',
        content: `请基于以下完整待压缩历史生成结构化摘要：\n\n${fullTranscript}`,
        timestamp: Date.now(),
      },
    ]
    let previewAcc = ''
    let lastPreviewEmitAt = 0
    try {
      const out = await streamModel({
        binding: options.summarizerBinding,
        messages: promptMsgs,
        tools: [],
        maxOutputTokens: 1400,
        enablePromptCache: false,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
        onDelta: (delta) => {
          if (delta.type === 'text_delta' && delta.text) {
            previewAcc += delta.text
            const now = Date.now()
            if (now - lastPreviewEmitAt >= 90) {
              lastPreviewEmitAt = now
              emitProgress({
                stage: 'summarizing',
                tokensBefore: cut.tokensBefore,
                summarizedCount: cut.toSummarize.length,
                keptCount: cut.keptEntries.length,
                modelId: options.summarizerBinding?.model.id,
                previewText: previewAcc.slice(-260),
                message: `正在提炼 ${cut.toSummarize.length} 条早期上下文`,
              })
            }
          }
        },
      })
      if (options.signal?.aborted) {
        emitProgress({ stage: 'cancelled', message: '已取消压缩' })
        return { status: 'cancelled', reason: '已取消压缩', entry: null }
      }
      summaryUsage = out.message.usage
      const llmText = out.message.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('')
        .trim()
      if (out.message.stopReason === 'stop' && llmText) {
        summary = clipMiddle(llmText, 4800)
        summarySource = 'llm'
        summaryModel = options.summarizerBinding.model.id
      }
    } catch {
      if (options.signal?.aborted) {
        emitProgress({ stage: 'cancelled', message: '已取消压缩' })
        return { status: 'cancelled', reason: '已取消压缩', entry: null }
      }
      // 摘要模型调用失败时静默降级至确定性结构化摘要
    }
  }

  if (options.signal?.aborted) {
    emitProgress({ stage: 'cancelled', message: '已取消压缩' })
    return { status: 'cancelled', reason: '已取消压缩', entry: null }
  }

  if (!summary) {
    summary = buildDeterministicSummary(cut, previousSummary)
    summarySource = 'deterministic'
    summaryModel = undefined
  }

  const tokensAfter = estimateTokensAfterCompaction(summary, cut)

  emitProgress({
    stage: 'writing',
    tokensBefore: cut.tokensBefore,
    tokensAfter,
    summarizedCount: cut.toSummarize.length,
    keptCount: cut.keptEntries.length,
    summarySource,
    modelId: summaryModel,
    message: '正在写入压缩检查点',
  })

  if (summaryUsage && options.summarizerBinding) {
    const { model, token } = options.summarizerBinding
    const kind = options.trigger === 'automatic' ? 'compaction' : 'manual_compaction'
    options.session.appendUsage(kind, model.vendor, model.id, token.label, summaryUsage)
  }
  const entry = options.session.appendCompaction({
    summary,
    firstKeptEntryId: cut.firstKeptEntryId,
    tokensBefore: cut.tokensBefore,
    tokensAfter,
    summarizedCount: cut.toSummarize.length,
    summarySource,
    ...(summaryModel ? { summaryModel } : {}),
    summaryTokens: summaryUsage?.totalTokens,
    mode: 'client-pi',
    readFiles: cut.readFiles,
    modifiedFiles: cut.modifiedFiles,
  })

  emitProgress({
    stage: 'done',
    tokensBefore: cut.tokensBefore,
    tokensAfter,
    summarizedCount: cut.toSummarize.length,
    keptCount: cut.keptEntries.length,
    summarySource,
    modelId: summaryModel,
    message: '压缩完成',
  })

  return {
    status: 'compacted',
    entry,
    tokensBefore: cut.tokensBefore,
    tokensAfter,
    summarizedCount: cut.toSummarize.length,
    keptCount: cut.keptEntries.length,
    summarySource,
    summaryModel,
  }
}

/** 执行纯客户端 Pi 风格结构化压缩并写入树状 JSONL（兼容旧调用方） */
export async function compactSessionClientPi(options: ClientCompactOptions): Promise<CompactionEntry | null> {
  const result = await compactSessionClientPiDetailed(options)
  return result.entry
}

export interface ServerCompactResult {
  ok: boolean
  httpStatus: number
  error?: string
  outputItems: unknown[]
  hasOpaqueCompactionItem: boolean
  inputTokens?: number
  outputTokens?: number
}

/** 调用易拓 POST /v1/responses/compact（用于 E3 实验对比服务端不透明压缩项在跨厂商时的兼容性） */
export async function callResponsesCompactEndpoint(options: {
  binding: ActiveModelBinding
  instructions: string
  input: unknown[]
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<ServerCompactResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const origin = options.binding.token.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
  const url = `${origin}/v1/responses/compact`

  const resp = await fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    signal: options.signal,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${options.binding.token.apiKey}`,
    },
    body: JSON.stringify({
      model: options.binding.model.id,
      instructions: options.instructions || 'You are a helpful coding assistant.',
      input: options.input,
    }),
  })

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    return {
      ok: false,
      httpStatus: resp.status,
      error: errText.slice(0, 400),
      outputItems: [],
      hasOpaqueCompactionItem: false,
    }
  }

  const json = (await resp.json()) as {
    output?: Array<Record<string, unknown>>
    usage?: { input_tokens?: number; output_tokens?: number }
  }
  const outputItems = Array.isArray(json.output) ? json.output : []
  const hasOpaqueCompactionItem = outputItems.some(
    (item) => item?.type === 'compaction' || typeof item?.encrypted_content === 'string',
  )

  return {
    ok: true,
    httpStatus: resp.status,
    outputItems,
    hasOpaqueCompactionItem,
    inputTokens: json.usage?.input_tokens,
    outputTokens: json.usage?.output_tokens,
  }
}
