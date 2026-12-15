/**
 * 易拓网关三厂商原生协议适配器 + 模型发现器（路线 C：子路径按需接入 @earendil-works/pi-ai）
 *
 * 严格按子路径引入 3 个原生协议适配器，绝不引入 @google/genai、@aws-sdk 或任何原生插件：
 * - Codex / OpenAI Responses: `@earendil-works/pi-ai/api/openai-responses`
 *   POST /v1/responses（强制 store:false、通过 onPayload 提炼顶层 instructions、剔除被拒的 max_output_tokens）
 * - Claude / Anthropic Messages: `@earendil-works/pi-ai/api/anthropic-messages`
 *   POST /v1/messages（剥离 baseUrl 末尾 /v1 防止 /v1/v1/messages、保留 Bearer + x-api-key、保留 cache_control 断点、透传 cacheRead/cacheWrite）
 * - DeepSeek (含 deepseek-v4.1 / deepseek-v4.1-flash) & OpenAI Chat Compat: `@earendil-works/pi-ai/api/openai-completions`
 *   POST /v1/chat/completions（显式 DeepSeek compat 配置，自动补齐历史 assistant.reasoning_content）
 *
 * 关键不变量：传入 pi-ai Model.provider 一律使用逻辑厂商 vendor（'codex' | 'claude' | 'deepseek' | 'other'）而非 tokenId，
 * 确保同模型多令牌热切时不触发 transformMessages 误判跨厂商、零损保留 thinking 签名与 toolCallId。
 */

import { createHash } from 'node:crypto'
import { stream as streamAnthropicMessagesPi } from '@earendil-works/pi-ai/api/anthropic-messages'
import { stream as streamOpenAICompletionsPi } from '@earendil-works/pi-ai/api/openai-completions'
import { stream as streamOpenAIResponsesPi } from '@earendil-works/pi-ai/api/openai-responses'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import type {
  AssistantMessage as PiAssistantMessage,
  AssistantMessageEventStream as PiEventStream,
  Context as PiContext,
  Model as PiModel,
  ProviderResponse as PiProviderResponse,
  StopReason as PiStopReason,
  Tool as PiTool,
} from '@earendil-works/pi-ai'
import { canonicalMessageToPiMessage, transformMessages } from './transform'
import {
  emptyUsage,
  type ActiveModelBinding,
  type AssistantContentBlock,
  type AssistantMessage,
  type CanonicalMessage,
  type ModelDescriptor,
  type ModelStreamDelta,
  type StopReason,
  type ThinkingLevel,
  type TokenPoolEntry,
  type ToolCallBlock,
  type ToolDefinition,
  type Usage,
  type Vendor,
  type WireProtocol,
} from './types'

export interface StreamModelOptions {
  binding: ActiveModelBinding
  messages: readonly CanonicalMessage[]
  tools: readonly ToolDefinition[]
  signal?: AbortSignal
  maxOutputTokens?: number
  promptCacheKey?: string
  /** 是否显式注入提示词缓存断点（Claude cache_control / OpenAI prompt_cache_key） */
  enablePromptCache?: boolean
  onDelta?: (delta: ModelStreamDelta) => void
  fetchImpl?: typeof fetch
}

export interface StreamModelMetrics {
  httpStatus: number
  ttftMs: number | null
  totalMs: number
  endpoint: string
  protocol: WireProtocol
  /** 服务端通过 Retry-After / Retry-After-Ms 建议的重试等待毫秒数 */
  retryAfterMs?: number
}

export interface StreamModelOutput {
  message: AssistantMessage
  metrics: StreamModelMetrics
}

function normalizeBaseOrigin(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/** 将 promptCacheKey 归一化为纯 ASCII 且 ≤64 字符的安全键（适配 HTTP session-id 头与 OpenAI prompt_cache_key） */
function sanitizeSessionCacheKey(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^[a-zA-Z0-9:._-]{1,64}$/.test(trimmed)) return trimmed
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 24)
  const prefix = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 32)
  return prefix ? `${prefix}_${hash}` : `yw_${hash}`
}

/** 从响应头解析 Retry-After-Ms / Retry-After（毫秒） */
export function parseRetryAfterMs(headers: Headers | Record<string, string> | undefined): number | undefined {
  if (!headers) return undefined
  const readHeader = (name: string): string | null => {
    if (headers instanceof Headers) return headers.get(name)
    const lower = name.toLowerCase()
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return v
    }
    return null
  }

  const msRaw = readHeader('retry-after-ms')
  if (msRaw) {
    const ms = Number.parseFloat(msRaw)
    if (Number.isFinite(ms) && ms >= 0) return Math.round(ms)
  }

  const secRaw = readHeader('retry-after')
  if (secRaw) {
    const secs = Number.parseFloat(secRaw)
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.round(secs * 1000)
    }
    const dateMs = Date.parse(secRaw)
    if (!Number.isNaN(dateMs)) {
      return Math.max(0, dateMs - Date.now())
    }
  }
  return undefined
}

/** 将易拓 /v1/models 返回项解析为带原生协议与令牌归属的 ModelDescriptor（过滤掉 Gemini） */
export function inferModelDescriptor(
  raw: { id: string; owned_by?: string; supported_endpoint_types?: string[] },
  token: TokenPoolEntry,
): ModelDescriptor | null {
  const id = raw.id.trim()
  if (!id) return null
  const lower = id.toLowerCase()
  const owner = (raw.owned_by ?? '').toLowerCase()
  const endpoints = Array.isArray(raw.supported_endpoint_types) ? raw.supported_endpoint_types : []

  // 产品约束：不纳入 Gemini / Gemma / Imagen
  if (lower.includes('gemini') || lower.includes('gemma') || lower.includes('imagen') || owner.includes('gemini')) {
    return null
  }

  if (/^(?:gpt-image|dall-e|text-embedding|whisper|tts|bge-reranker)(?:-|$)/.test(lower)) return null

  let vendor: Vendor
  let protocol: WireProtocol = 'openai-chat'

  if (lower.includes('claude') || owner.includes('claude') || owner.includes('anthropic')) {
    vendor = 'claude'
    protocol =
      endpoints.length === 0 || endpoints.includes('anthropic')
        ? 'anthropic-messages'
        : 'openai-chat'
  } else if (lower.includes('deepseek') || owner.includes('deepseek')) {
    vendor = 'deepseek'
    protocol = 'deepseek-chat'
  } else if (
    lower.includes('codex') ||
    /^gpt-/.test(lower) ||
    /^o[134]($|[-.])/.test(lower) ||
    /^chatgpt-/.test(lower) ||
    owner === 'codex'
  ) {
    vendor = 'codex'
    protocol =
      endpoints.includes('openai-response') || owner === 'codex' || lower.includes('codex') || lower.startsWith('gpt-5')
        ? 'openai-responses'
        : 'openai-chat'
  } else {
    vendor = 'other'
    protocol = 'openai-chat'
  }

  const supportsServerCompact =
    protocol === 'openai-responses' && (endpoints.includes('openai-response-compact') || vendor === 'codex')

  const supportsVision =
    vendor === 'claude' || vendor === 'codex'
      ? true
      : vendor === 'deepseek'
        ? false
        : /(?:^|[-_.])(vl|vision|omni)(?:$|[-_.0-9])/.test(lower) || /glm-\d+(?:\.\d+)?v(?:$|[-_.])/.test(lower)

  return {
    id,
    displayName: id,
    vendor,
    protocol,
    supportedEndpoints: endpoints,
    supportsServerCompact,
    supportsReasoning: true,
    supportsVision,
    contextWindow: vendor === 'claude' ? 200_000 : vendor === 'codex' ? 272_000 : 128_000,
    tokenId: token.id,
    tokenLabel: token.label,
    tokenGroup: token.group,
  }
}

/** 从网关或直连厂商发现单个令牌池条目下可用模型（兼容易拓、OpenAI、Anthropic、DeepSeek 等 BYOK 端点） */
export async function discoverModelsForToken(
  token: TokenPoolEntry,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ModelDescriptor[]> {
  const origin = normalizeBaseOrigin(token.baseUrl)
  const url = `${origin}/v1/models`
  const isOfficialAnthropic = /api\.anthropic\.com$/i.test(new URL(url).hostname)
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token.apiKey}`,
  }
  if (isOfficialAnthropic) {
    headers['x-api-key'] = token.apiKey
    headers['anthropic-version'] = '2023-06-01'
  }
  const resp = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    signal,
    headers,
  })
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    throw new Error(`获取模型列表失败（HTTP ${resp.status}）：${body.slice(0, 200)}`)
  }
  const json = (await resp.json()) as {
    data?: Array<{ id: string; owned_by?: string; supported_endpoint_types?: string[] }>
  }
  const models: ModelDescriptor[] = []
  for (const item of json.data ?? []) {
    if (!item?.id) continue
    const descriptor = inferModelDescriptor(item, token)
    if (descriptor) models.push(descriptor)
  }
  return models
}

// ============================================================================
// pi-ai 适配公共转换层
// ============================================================================

function toPiTools(tools: readonly ToolDefinition[]): PiTool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }))
}

function buildPiTranscriptContext(
  messages: readonly CanonicalMessage[],
  tools: readonly ToolDefinition[],
  binding: ActiveModelBinding,
) {
  const sanitized = transformMessages(messages, {
    targetModel: binding.model, targetProtocol: binding.protocolOverride ?? binding.model.protocol,
  })
  const piContext: PiContext = {
    messages: sanitized.map(canonicalMessageToPiMessage),
    tools: tools.length > 0 ? toPiTools(tools) : undefined,
  }
  return normalizeContext(piContext)
}

function mapPiStopReason(reason: PiStopReason, aborted?: boolean): StopReason {
  if (aborted) return 'aborted'
  switch (reason) {
    case 'toolUse':
    case 'length':
    case 'aborted':
    case 'error':
    case 'stop':
      return reason
    default:
      return 'stop'
  }
}

export const EMPTY_MODEL_RESPONSE = '模型未返回内容，请重试或切换模型'

function piAssistantToCanonical(
  piMsg: PiAssistantMessage,
  binding: ActiveModelBinding,
  protocol: WireProtocol,
  aborted?: boolean,
): AssistantMessage {
  const content: AssistantContentBlock[] = []
  for (const block of piMsg.content) {
    if (block.type === 'text') {
      if (block.text.length > 0 || block.textSignature) {
        content.push({
          type: 'text',
          text: block.text,
          ...(block.textSignature ? { textSignature: block.textSignature } : {}),
        })
      }
    } else if (block.type === 'thinking') {
      content.push({
        type: 'thinking',
        thinking: block.thinking,
        ...(block.thinkingSignature ? { thinkingSignature: block.thinkingSignature } : {}),
        ...(block.redacted ? { redacted: true } : {}),
      })
    } else if (block.type === 'toolCall') {
      content.push({
        type: 'toolCall',
        id: block.id,
        name: block.name,
        arguments: (block.arguments ?? {}) as Record<string, unknown>,
      })
    }
  }

  const usage: Usage = {
    inputTokens: piMsg.usage?.input ?? 0,
    outputTokens: piMsg.usage?.output ?? 0,
    cacheReadTokens: piMsg.usage?.cacheRead ?? 0,
    cacheWriteTokens: piMsg.usage?.cacheWrite ?? 0,
    totalTokens: piMsg.usage?.totalTokens ?? 0,
  }

  let stopReason = mapPiStopReason(piMsg.stopReason, aborted)
  const hasTool = content.some(b => b.type === 'toolCall')
  if (stopReason === 'stop' && hasTool) stopReason = 'toolUse'
  const empty = (stopReason === 'stop' || stopReason === 'toolUse') && !hasTool &&
    !content.some(b => b.type === 'text' && b.text.trim())
  if (empty) stopReason = 'error'

  return {
    role: 'assistant',
    content,
    vendor: binding.model.vendor,
    protocol,
    model: binding.model.id,
    tokenId: binding.token.id,
    tokenLabel: binding.token.label,
    thinkingLevel: binding.thinkingLevel,
    usage,
    stopReason,
    errorMessage: piMsg.errorMessage || (empty ? EMPTY_MODEL_RESPONSE : undefined),
    timestamp: piMsg.timestamp || Date.now(),
  }
}

function mapThinkingToResponsesEffort(level: ThinkingLevel): 'low' | 'medium' | 'high' | undefined {
  if (level === 'off') return undefined
  if (level === 'max') return 'high'
  return level
}

function mapThinkingToAnthropicBudget(level: ThinkingLevel): number {
  switch (level) {
    case 'off':
      return 0
    case 'low':
      return 2048
    case 'medium':
      return 4096
    case 'high':
      return 8192
    case 'max':
      return 16384
  }
}

function mapThinkingToCompletionsEffort(level: ThinkingLevel, isDeepSeek: boolean): 'low' | 'medium' | 'high' | 'max' | undefined {
  if (level === 'off') return undefined
  if (level === 'max') return isDeepSeek ? 'max' : 'high'
  return level
}

function buildErrorAssistant(
  binding: ActiveModelBinding,
  protocol: WireProtocol,
  errorMessage: string,
  aborted = false,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    vendor: binding.model.vendor,
    protocol,
    model: binding.model.id,
    tokenId: binding.token.id,
    tokenLabel: binding.token.label,
    thinkingLevel: binding.thinkingLevel,
    usage: emptyUsage(),
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage: aborted ? undefined : errorMessage,
    timestamp: Date.now(),
  }
}

interface InstrumentedTransport {
  fetch: typeof fetch
  onResponse: (response: PiProviderResponse) => void
  getHttpStatus: () => number
  getRetryAfterMs: () => number | undefined
}

function createInstrumentedTransport(customFetch?: typeof fetch): InstrumentedTransport {
  const baseFetch = customFetch ?? fetch
  let httpStatus = 0
  let retryAfterMs: number | undefined

  const wrapped = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const nextInit: Parameters<typeof fetch>[1] = init
      ? { ...init, redirect: init.redirect ?? 'error' }
      : { redirect: 'error' }
    const resp = await baseFetch(input, nextInit)
    httpStatus = resp.status
    const parsed = parseRetryAfterMs(resp.headers)
    if (parsed !== undefined) retryAfterMs = parsed
    return resp
  }) as typeof fetch

  return {
    fetch: wrapped,
    onResponse: (response: PiProviderResponse) => {
      httpStatus = response.status
      const parsed = parseRetryAfterMs(response.headers)
      if (parsed !== undefined) retryAfterMs = parsed
    },
    getHttpStatus: () => httpStatus,
    getRetryAfterMs: () => retryAfterMs,
  }
}

async function consumePiStream(
  piStream: PiEventStream,
  opts: {
    binding: ActiveModelBinding
    protocol: WireProtocol
    endpoint: string
    startedAt: number
    signal?: AbortSignal
    onDelta?: (delta: ModelStreamDelta) => void
    transport: InstrumentedTransport
  },
): Promise<StreamModelOutput> {
  const { binding, protocol, endpoint, startedAt, signal, onDelta, transport } = opts
  let ttftMs: number | null = null
  let finalPiMsg: PiAssistantMessage | undefined

  try {
    for await (const ev of piStream) {
      if (ev.type === 'text_delta') {
        if (ev.delta) {
          if (ttftMs === null) ttftMs = performance.now() - startedAt
          onDelta?.({ type: 'text_delta', text: ev.delta })
        }
      } else if (ev.type === 'thinking_delta') {
        if (ev.delta) {
          if (ttftMs === null) ttftMs = performance.now() - startedAt
          onDelta?.({ type: 'thinking_delta', text: ev.delta })
        }
      } else if (ev.type === 'toolcall_start') {
        onDelta?.({ type: 'tool_call_start' })
      } else if (ev.type === 'toolcall_delta') {
        onDelta?.({ type: 'tool_call_delta', text: ev.delta })
      } else if (ev.type === 'toolcall_end') {
        const tc: ToolCallBlock = {
          type: 'toolCall',
          id: ev.toolCall.id,
          name: ev.toolCall.name,
          arguments: (ev.toolCall.arguments ?? {}) as Record<string, unknown>,
        }
        onDelta?.({ type: 'tool_call_end', toolCall: tc })
      } else if (ev.type === 'done') {
        finalPiMsg = ev.message
      } else if (ev.type === 'error') {
        finalPiMsg = ev.error
      }
    }
    if (!finalPiMsg) {
      finalPiMsg = await piStream.result()
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    const msg = buildErrorAssistant(binding, protocol, errMsg, Boolean(signal?.aborted))
    onDelta?.({ type: msg.stopReason === 'error' ? 'error' : 'done', message: msg, error: msg.errorMessage })
    return {
      message: msg,
      metrics: {
        httpStatus: transport.getHttpStatus(),
        ttftMs,
        totalMs: performance.now() - startedAt,
        endpoint,
        protocol,
        retryAfterMs: transport.getRetryAfterMs(),
      },
    }
  }

  const message = piAssistantToCanonical(finalPiMsg, binding, protocol, Boolean(signal?.aborted))
  onDelta?.({
    type: message.stopReason === 'error' ? 'error' : 'done',
    message,
    error: message.errorMessage,
  })

  return {
    message,
    metrics: {
      httpStatus: transport.getHttpStatus(),
      ttftMs,
      totalMs: performance.now() - startedAt,
      endpoint,
      protocol,
      retryAfterMs: transport.getRetryAfterMs(),
    },
  }
}

// ============================================================================
// 1. OpenAI / Codex Responses API（pi-ai/api/openai-responses -> POST /v1/responses）
// ============================================================================

async function streamOpenAIResponses(opts: StreamModelOptions): Promise<StreamModelOutput> {
  const startedAt = performance.now()
  const { binding, tools, signal, onDelta } = opts
  const origin = normalizeBaseOrigin(binding.token.baseUrl)
  const baseUrl = `${origin}/v1`
  const endpoint = `${baseUrl}/responses`
  const transport = createInstrumentedTransport(opts.fetchImpl)

  const piModel: PiModel<'openai-responses'> = {
    id: binding.model.id,
    name: binding.model.displayName,
    api: 'openai-responses',
    // 使用逻辑 vendor（codex）而非 tokenId，保障同模型换令牌零损热切
    provider: binding.model.vendor,
    baseUrl,
    reasoning: binding.model.supportsReasoning,
    input: binding.model.supportsVision ? ['text', 'image'] : ['text'],
    thinkingLevelMap: { off: null },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: binding.model.contextWindow,
    maxTokens: 16_384,
    compat: {
      supportsDeveloperRole: true,
      supportsMaxOutputTokens: false,
      promptCacheKeyMode: 'enabled',
    },
  }

  const context = buildPiTranscriptContext(opts.messages, tools, binding)
  const effort = mapThinkingToResponsesEffort(binding.thinkingLevel)
  const enableCache = opts.enablePromptCache !== false

  const piStream = streamOpenAIResponsesPi(piModel, context, {
    apiKey: binding.token.apiKey,
    signal,
    fetch: transport.fetch,
    maxRetries: 0,
    reasoningEffort: effort,
    reasoningSummary: effort ? 'auto' : undefined,
    cacheRetention: enableCache ? 'short' : 'none',
    sessionId: enableCache ? sanitizeSessionCacheKey(opts.promptCacheKey) : undefined,
    onResponse: transport.onResponse,
    onPayload: (rawPayload) => {
      const payload = { ...(rawPayload as Record<string, unknown>) }
      // 强制 apiyituo Codex 渠道硬约束：store=false，不发 max_output_tokens，首条 system/developer 提炼至顶层 instructions
      payload.store = false
      delete payload.max_output_tokens

      const rawInput = Array.isArray(payload.input) ? payload.input : []
      const instructionParts: string[] = []
      const filteredInput: unknown[] = []
      for (const item of rawInput) {
        const rec = item as Record<string, unknown> | null
        if (rec && (rec.role === 'developer' || rec.role === 'system') && typeof rec.content === 'string') {
          if (rec.content.trim()) instructionParts.push(rec.content.trim())
          continue
        }
        filteredInput.push(item)
      }
      const existingInstructions =
        typeof payload.instructions === 'string' && payload.instructions.trim()
          ? [payload.instructions.trim()]
          : []
      payload.instructions =
        [...existingInstructions, ...instructionParts].join('\n\n') ||
        'You are a helpful coding assistant.'
      payload.input = filteredInput
      return payload
    },
  })

  return consumePiStream(piStream, {
    binding,
    protocol: 'openai-responses',
    endpoint,
    startedAt,
    signal,
    onDelta,
    transport,
  })
}

// ============================================================================
// 2. Anthropic Messages API（pi-ai/api/anthropic-messages -> POST /v1/messages）
// ============================================================================

async function streamAnthropicMessages(opts: StreamModelOptions): Promise<StreamModelOutput> {
  const startedAt = performance.now()
  const { binding, tools, signal, onDelta } = opts
  // 剥离末尾 /v1，防止 @anthropic-ai/sdk 拼出 /v1/v1/messages
  const origin = normalizeBaseOrigin(binding.token.baseUrl)
  const endpoint = `${origin}/v1/messages`
  const transport = createInstrumentedTransport(opts.fetchImpl)

  const budget = opts.maxOutputTokens ? 0 : mapThinkingToAnthropicBudget(binding.thinkingLevel)
  const maxTokens = opts.maxOutputTokens ?? budget + 4096
  const enableCache = opts.enablePromptCache !== false
  // pi-ai 用 off: null 省略 thinking。Sonnet 4.6 的短规划对照中，省略时三次触顶，显式关闭均完成。
  const explicitOff = /(?:^|\/)claude-sonnet-4[-.]6(?:-\d{8})?$/i.test(binding.model.id)

  const piModel: PiModel<'anthropic-messages'> = {
    id: binding.model.id,
    name: binding.model.displayName,
    api: 'anthropic-messages',
    // 使用逻辑 vendor（claude）而非 tokenId，保障同模型换令牌零损热切
    provider: binding.model.vendor,
    baseUrl: origin,
    reasoning: binding.model.supportsReasoning,
    input: binding.model.supportsVision ? ['text', 'image'] : ['text'],
    thinkingLevelMap: explicitOff ? undefined : { off: null },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: binding.model.contextWindow,
    maxTokens,
    compat: {
      supportsCacheControlOnTools: true,
      supportsEagerToolInputStreaming: false,
      supportsMessageThreads: false,
    },
  }

  const context = buildPiTranscriptContext(opts.messages, tools, binding)

  const piStream = streamAnthropicMessagesPi(piModel, context, {
    apiKey: binding.token.apiKey,
    signal,
    fetch: transport.fetch,
    maxRetries: 0,
    maxTokens,
    thinkingEnabled: budget > 0,
    thinkingBudgetTokens: budget > 0 ? budget : undefined,
    cacheRetention: enableCache ? 'short' : 'none',
    sessionId: enableCache ? sanitizeSessionCacheKey(opts.promptCacheKey) : undefined,
    // 兼容易拓网关 Bearer 与 x-api-key 双鉴权头
    headers: {
      Authorization: `Bearer ${binding.token.apiKey}`,
      'x-api-key': binding.token.apiKey,
    },
    onResponse: transport.onResponse,
    onPayload: (rawPayload) => {
      const payload = { ...(rawPayload as Record<string, unknown>) }
      // 非 Opus 4.7 的 budget thinking 去掉高版本 display 字段以保证中继最高兼容性
      if (
        payload.thinking &&
        typeof payload.thinking === 'object' &&
        (payload.thinking as Record<string, unknown>).type === 'enabled' &&
        !binding.model.id.includes('4-7')
      ) {
        const thinkingCopy = { ...(payload.thinking as Record<string, unknown>) }
        delete thinkingCopy.display
        payload.thinking = thinkingCopy
      }
      return payload
    },
  })

  return consumePiStream(piStream, {
    binding,
    protocol: 'anthropic-messages',
    endpoint,
    startedAt,
    signal,
    onDelta,
    transport,
  })
}

// ============================================================================
// 3. DeepSeek Chat（含 deepseek-v4.1 / deepseek-v4.1-flash）& OpenAI Chat Compat
//    （pi-ai/api/openai-completions -> POST /v1/chat/completions）
// ============================================================================

async function streamChatCompletions(
  opts: StreamModelOptions,
  protocol: 'deepseek-chat' | 'openai-chat',
): Promise<StreamModelOutput> {
  const startedAt = performance.now()
  const { binding, tools, signal, onDelta } = opts
  const origin = normalizeBaseOrigin(binding.token.baseUrl)
  const baseUrl = `${origin}/v1`
  const endpoint = `${baseUrl}/chat/completions`
  const isDeepSeek = protocol === 'deepseek-chat' && binding.model.vendor !== 'other'
  const transport = createInstrumentedTransport(opts.fetchImpl)

  const piModel: PiModel<'openai-completions'> = {
    id: binding.model.id,
    name: binding.model.displayName,
    api: 'openai-completions',
    // 使用逻辑 vendor（deepseek / codex / claude / other）而非 tokenId，保障同模型换令牌零损热切
    provider: binding.model.vendor,
    baseUrl,
    reasoning: binding.model.supportsReasoning,
    input: binding.model.supportsVision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: binding.model.contextWindow,
    maxTokens: 8192,
    compat: isDeepSeek
      ? {
          thinkingFormat: 'deepseek',
          requiresReasoningContentOnAssistantMessages: true,
          supportsStore: false,
          supportsDeveloperRole: false,
          maxTokensField: 'max_tokens',
          supportsReasoningEffort: true,
          supportsStrictMode: false,
        }
      : {
          thinkingFormat: 'openai',
          requiresReasoningContentOnAssistantMessages: false,
          supportsStore: false,
          supportsDeveloperRole: false,
          maxTokensField: 'max_tokens',
          supportsReasoningEffort: true,
          supportsStrictMode: false,
        },
  }

  const context = buildPiTranscriptContext(opts.messages, tools, binding)
  const reasoningEffort = mapThinkingToCompletionsEffort(binding.thinkingLevel, isDeepSeek)
  const enableCache = opts.enablePromptCache !== false

  const piStream = streamOpenAICompletionsPi(piModel, context, {
    apiKey: binding.token.apiKey,
    signal,
    fetch: transport.fetch,
    maxRetries: 0,
    maxTokens: opts.maxOutputTokens,
    reasoningEffort,
    cacheRetention: enableCache ? 'short' : 'none',
    sessionId: enableCache ? sanitizeSessionCacheKey(opts.promptCacheKey) : undefined,
    onResponse: transport.onResponse,
    onPayload: (rawPayload) => {
      if (!isDeepSeek && binding.model.supportsVision) return rawPayload
      const payload = { ...(rawPayload as Record<string, unknown>) }
      if (Array.isArray(payload.messages)) {
        payload.messages = payload.messages.map((item) => {
          const rec = item as Record<string, unknown> | null
          if (rec && rec.role === 'user' && Array.isArray(rec.content)) {
            const parts = rec.content as Array<Record<string, unknown>>
            if (parts.every((p) => p && p.type === 'text' && typeof p.text === 'string')) {
              return {
                ...rec,
                content: parts.map((p) => String(p.text)).join('\n'),
              }
            }
          }
          return item
        })
      }
      return payload
    },
  })

  return consumePiStream(piStream, {
    binding,
    protocol,
    endpoint,
    startedAt,
    signal,
    onDelta,
    transport,
  })
}

/** 统一模型流式调用入口：按 ActiveModelBinding.protocolOverride 或模型原生 protocol 自动路由 */
export async function streamModel(opts: StreamModelOptions): Promise<StreamModelOutput> {
  const protocol = opts.binding.protocolOverride ?? opts.binding.model.protocol
  switch (protocol) {
    case 'openai-responses':
      return streamOpenAIResponses(opts)
    case 'anthropic-messages':
      return streamAnthropicMessages(opts)
    case 'deepseek-chat':
      return streamChatCompletions(opts, 'deepseek-chat')
    case 'openai-chat':
      return streamChatCompletions(opts, 'openai-chat')
  }
}
