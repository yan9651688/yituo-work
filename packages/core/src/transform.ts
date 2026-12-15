/**
 * 跨厂商规范消息净化与投影器（基于 @earendil-works/pi-ai/api/transform-messages）
 *
 * 保障 7 条硬协议不变量，使 Codex / Claude / DeepSeek 任意 6 条定向切换、同模型多令牌热切与中断接力均不触发协议 400：
 * 1. 异构推理隔离：跨厂商/跨模型丢弃对方 thinking 块与厂商专属签名；同模型多令牌热切使用逻辑 vendor 作为 provider，零损保留 thinking 签名。
 * 2. ToolCall ID 双向归一化：按目标协议字符集与长度上限归一化，并同步映射后续 toolResult。
 * 3. 孤儿 ToolCall 自动补齐：工具执行中断或被用户消息打断时，补齐合成错误 toolResult。
 * 4. 跳过残缺助手轮次：过滤 stopReason 为 error / aborted 的半截 assistant 消息，并清理其悬空 toolResult。
 * 5. 多模态降级：非视觉模型将图片转为占位文本；Anthropic 拒绝错误 tool_result 内嵌图时拆出。
 * 6. 中途 system 重排护栏：绝不把 system 消息插入 toolCall 与其 toolResult 之间。
 * 7. DeepSeek reasoning_content 兼容：由 pi-ai openai-completions 的 compat 选项对历史 assistant 自动补齐 reasoning_content。
 */

import { createHash } from 'node:crypto'
import {
  splitErrorToolResultImages as piSplitErrorToolResultImages,
  transformMessages as piTransformMessages,
} from '@earendil-works/pi-ai/api/transform-messages'
import type {
  Api as PiApi,
  AssistantMessage as PiAssistantMessage,
  JsonObject as PiJsonObject,
  Message as PiMessage,
  Model as PiModel,
  StopReason as PiStopReason,
  ToolResultMessage as PiToolResultMessage,
} from '@earendil-works/pi-ai'
import type {
  AssistantContentBlock,
  AssistantMessage,
  CanonicalMessage,
  ImageBlock,
  ModelDescriptor,
  StopReason,
  ToolCallBlock,
  ToolResultMessage,
  UserContentBlock,
  Vendor,
  WireProtocol,
} from './types'

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

function sanitizeIdPart(part: string): string {
  const cleaned = part.replace(/[^a-zA-Z0-9_-]/g, '_')
  const trimmed = cleaned.length > 64 ? cleaned.slice(0, 64) : cleaned
  return trimmed.replace(/_+$/, '') || `tc_${shortHash(part)}`
}

export function mapWireProtocolToPiApi(protocol: WireProtocol): 'openai-responses' | 'anthropic-messages' | 'openai-completions' {
  switch (protocol) {
    case 'openai-responses':
      return 'openai-responses'
    case 'anthropic-messages':
      return 'anthropic-messages'
    case 'deepseek-chat':
    case 'openai-chat':
      return 'openai-completions'
  }
}

function isValidToolCallIdForProtocol(id: string, targetProtocol: WireProtocol): boolean {
  if (!id) return false
  if (targetProtocol === 'openai-responses') {
    if (id.includes('|')) {
      const [callId = '', itemId = ''] = id.split('|')
      return (
        /^[a-zA-Z0-9_-]{1,64}$/.test(callId) &&
        /^fc_[a-zA-Z0-9_-]{1,61}$/.test(itemId)
      )
    }
    return /^[a-zA-Z0-9_-]{1,64}$/.test(id)
  }
  return /^[a-zA-Z0-9_-]{1,64}$/.test(id)
}

/** 根据目标协议生成合法且稳定的 toolCallId */
export function normalizeToolCallIdForProtocol(
  id: string,
  targetProtocol: WireProtocol,
  isForeign: boolean,
): string {
  if (targetProtocol === 'anthropic-messages') {
    const clean = id.replace(/[^a-zA-Z0-9_-]/g, '_')
    if (clean.length > 0 && clean.length <= 64) return clean
    return `toolu_${shortHash(id)}`
  }
  if (targetProtocol === 'openai-responses') {
    if (id.includes('|')) {
      const [rawCallId = '', rawItemId = ''] = id.split('|')
      const callId = sanitizeIdPart(rawCallId)
      let itemId = isForeign ? `fc_${shortHash(rawItemId || id)}` : sanitizeIdPart(rawItemId)
      if (!itemId.startsWith('fc_')) itemId = sanitizeIdPart(`fc_${itemId}`)
      return `${callId}|${itemId}`
    }
    const callId = sanitizeIdPart(id)
    const itemId = `fc_${shortHash(id)}`
    return `${callId}|${itemId}`
  }
  // deepseek-chat / openai-chat
  const clean = id.replace(/[^a-zA-Z0-9_-]/g, '_')
  if (clean.length > 0 && clean.length <= 64) return clean
  return `call_${shortHash(id)}`
}

export interface SplitErrorToolImageResult {
  content: UserContentBlock[]
  caption: string
  images: ImageBlock[]
}

/** 专供 Anthropic：若 isError 的 tool_result 含图片，拆出到后续 user block（直接复用 pi-ai） */
export function splitErrorToolResultImages(
  msg: ToolResultMessage,
): SplitErrorToolImageResult | undefined {
  const piMsg: PiToolResultMessage = {
    role: 'toolResult',
    toolCallId: msg.toolCallId,
    toolName: msg.toolName,
    content: msg.content,
    isError: msg.isError,
    timestamp: msg.timestamp,
  }
  const split = piSplitErrorToolResultImages(piMsg)
  if (!split) return undefined
  return {
    content: split.content,
    caption: split.caption,
    images: split.images,
  }
}

export function canonicalMessageToPiMessage(msg: CanonicalMessage): PiMessage {
  if (msg.role === 'system') {
    return {
      role: 'system',
      content: msg.content,
      timestamp: msg.timestamp,
    }
  }
  if (msg.role === 'user') {
    return {
      role: 'user',
      content: msg.content,
      timestamp: msg.timestamp,
    }
  }
  if (msg.role === 'toolResult') {
    return {
      role: 'toolResult',
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
      content: msg.content,
      isError: msg.isError,
      timestamp: msg.timestamp,
    }
  }
  const piAssistant: PiAssistantMessage = {
    role: 'assistant',
    content: msg.content.map((block) => {
      if (block.type === 'toolCall') {
        return {
          type: 'toolCall',
          id: block.id,
          name: block.name,
          arguments: (block.arguments ?? {}) as PiJsonObject,
        }
      }
      return block
    }),
    api: mapWireProtocolToPiApi(msg.protocol),
    // 使用逻辑 vendor（codex / claude / deepseek / other），绝不使用 tokenId，保证同模型跨令牌零损热切
    provider: msg.vendor,
    model: msg.model,
    usage: {
      input: msg.usage.inputTokens,
      output: msg.usage.outputTokens,
      cacheRead: msg.usage.cacheReadTokens,
      cacheWrite: msg.usage.cacheWriteTokens,
      totalTokens: msg.usage.totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: msg.stopReason,
    errorMessage: msg.errorMessage,
    timestamp: msg.timestamp,
  }
  return piAssistant
}

function mapPiStopReason(reason: PiStopReason): StopReason {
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

export interface TransformOptions {
  targetModel: ModelDescriptor
  targetProtocol: WireProtocol
}

export function transformMessages(
  messages: readonly CanonicalMessage[],
  options: TransformOptions,
): CanonicalMessage[] {
  const { targetModel, targetProtocol } = options
  const targetPiApi = mapWireProtocolToPiApi(targetProtocol)
  const piTargetModel: PiModel<PiApi> = {
    id: targetModel.id,
    name: targetModel.displayName,
    api: targetPiApi,
    // 关键：以逻辑厂商 vendor 作为 provider，同模型换令牌时不触发跨厂商清洗
    provider: targetModel.vendor,
    baseUrl: 'https://www.yituohub.si/v1',
    reasoning: targetModel.supportsReasoning,
    input: targetModel.supportsVision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: targetModel.contextWindow,
    maxTokens: 16_384,
  }

  // 建立原始元数据索引，转换回 CanonicalMessage 时无损保留 protocol/tokenId/tokenLabel/details 等业务字段
  const assistantMetaByRef = new WeakMap<PiMessage, AssistantMessage>()
  const toolResultMetaByRef = new WeakMap<PiMessage, ToolResultMessage>()

  const header = messages.filter(m => m.role === 'system')
  const piInputs: PiMessage[] = messages.filter(m => m.role !== 'system').map((msg) => {
    const converted = canonicalMessageToPiMessage(msg)
    if (msg.role === 'assistant') assistantMetaByRef.set(converted, msg)
    if (msg.role === 'toolResult') toolResultMetaByRef.set(converted, msg)
    return converted
  })

  // 记录原消息按 timestamp+role+model 映射，因 pi-ai transformMessages 会浅拷贝对象
  const originalAssistantsByTimestamp = new Map<string, AssistantMessage[]>()
  const originalToolResultsByKey = new Map<string, ToolResultMessage[]>()
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      const k = `${msg.timestamp}:${msg.vendor}:${msg.model}`
      const list = originalAssistantsByTimestamp.get(k) ?? []
      list.push(msg)
      originalAssistantsByTimestamp.set(k, list)
    } else if (msg.role === 'toolResult') {
      const k = `${msg.timestamp}:${msg.toolName}`
      const list = originalToolResultsByKey.get(k) ?? []
      list.push(msg)
      originalToolResultsByKey.set(k, list)
    }
  }

  const transformedPi = piTransformMessages(
    piInputs,
    piTargetModel,
    (id) => normalizeToolCallIdForProtocol(id, targetProtocol, true),
  )

  // 将 pi-ai 净化结果还原为 CanonicalMessage，并做两项严格兜底：
  // 1) 同模型但 toolCallId 本身超长/含非法字符时按协议归一化并同步映射 toolResult；
  // 2) 过滤异构剥离 thinking 后变空的 assistant 及没有上游 toolCall 的悬空 toolResult。
  const sameModelIdRemap = new Map<string, string>()
  const canonical: CanonicalMessage[] = []
  if (header.length) canonical.push({ ...header[0]!, content: header.map(h => h.content).join('\n\n') })
  let activeToolCallIds = new Set<string>()

  for (const piMsg of transformedPi) {
    if (piMsg.role === 'user') {
      activeToolCallIds = new Set()
      canonical.push({
        role: 'user',
        content: piMsg.content,
        timestamp: piMsg.timestamp,
      })
      continue
    }

    if (piMsg.role === 'assistant') {
      activeToolCallIds = new Set()
      const orig =
        assistantMetaByRef.get(piMsg) ??
        originalAssistantsByTimestamp.get(`${piMsg.timestamp}:${piMsg.provider}:${piMsg.model}`)?.shift()

      const blocks: AssistantContentBlock[] = []
      for (const b of piMsg.content) {
        if (b.type === 'thinking') {
          blocks.push({
            type: 'thinking',
            thinking: b.thinking,
            thinkingSignature: b.thinkingSignature,
            redacted: b.redacted,
          })
        } else if (b.type === 'text') {
          if (b.text.length > 0 || b.textSignature) {
            blocks.push({
              type: 'text',
              text: b.text,
              textSignature: b.textSignature,
            })
          }
        } else if (b.type === 'toolCall') {
          let nextId = b.id
          if (!isValidToolCallIdForProtocol(nextId, targetProtocol)) {
            nextId = normalizeToolCallIdForProtocol(nextId, targetProtocol, false)
            if (nextId !== b.id) {
              sameModelIdRemap.set(b.id, nextId)
            }
          }
          activeToolCallIds.add(nextId)
          blocks.push({
            type: 'toolCall',
            id: nextId,
            name: b.name,
            arguments: b.arguments as Record<string, unknown>,
          })
        }
      }

      if (blocks.length === 0) continue

      const vendor: Vendor =
        orig?.vendor ??
        (piMsg.provider === 'codex' ||
        piMsg.provider === 'claude' ||
        piMsg.provider === 'deepseek' ||
        piMsg.provider === 'other'
          ? piMsg.provider
          : targetModel.vendor)

      canonical.push({
        role: 'assistant',
        content: blocks,
        vendor,
        protocol: orig?.protocol ?? targetProtocol,
        model: piMsg.model,
        tokenId: orig?.tokenId,
        tokenLabel: orig?.tokenLabel,
        thinkingLevel: orig?.thinkingLevel,
        usage: orig?.usage ?? {
          inputTokens: piMsg.usage.input,
          outputTokens: piMsg.usage.output,
          cacheReadTokens: piMsg.usage.cacheRead,
          cacheWriteTokens: piMsg.usage.cacheWrite,
          totalTokens: piMsg.usage.totalTokens,
        },
        stopReason: mapPiStopReason(piMsg.stopReason),
        errorMessage: piMsg.errorMessage,
        timestamp: piMsg.timestamp,
      })
      continue
    }

    if (piMsg.role === 'toolResult') {
      const remappedId = sameModelIdRemap.get(piMsg.toolCallId) ?? piMsg.toolCallId
      if (!activeToolCallIds.has(remappedId)) {
        // 丢弃上游 assistant 已因 aborted/error 被跳过的悬空 toolResult
        continue
      }
      activeToolCallIds.delete(remappedId)
      const orig =
        toolResultMetaByRef.get(piMsg) ??
        originalToolResultsByKey.get(`${piMsg.timestamp}:${piMsg.toolName}`)?.shift()
      canonical.push({
        role: 'toolResult',
        toolCallId: remappedId,
        toolName: piMsg.toolName,
        content: targetModel.supportsVision ? piMsg.content :
          piMsg.content.map(block => block.type === 'image' ? { type: 'text', text: '[此模型无法查看工具返回的图片]' } : block),
        isError: piMsg.isError,
        details: orig?.details,
        timestamp: piMsg.timestamp,
      })
    }
  }

  return canonical
}

/** 校验净化后消息流是否满足严格协议不变量（用于离线夹具与单测断言） */
export function validateCanonicalProtocolInvariants(
  messages: readonly CanonicalMessage[],
  targetProtocol: WireProtocol,
): string[] {
  const errors: string[] = []
  let expectedToolIds: Set<string> | null = null

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role === 'assistant') {
      if (expectedToolIds && expectedToolIds.size > 0) {
        errors.push(`消息 #${i} 前存在未闭合的 toolCall: ${[...expectedToolIds].join(',')}`)
      }
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        errors.push(`消息 #${i} 残留了 ${msg.stopReason} 状态的 assistant 消息`)
      }
      const calls = msg.content.filter((b): b is ToolCallBlock => b.type === 'toolCall')
      expectedToolIds = calls.length > 0 ? new Set(calls.map((c) => c.id)) : null
      for (const tc of calls) {
        if (targetProtocol === 'anthropic-messages' && !/^[a-zA-Z0-9_-]{1,64}$/.test(tc.id)) {
          errors.push(`Anthropic toolCall.id 不合规: ${tc.id}`)
        }
        if (targetProtocol === 'openai-responses' && tc.id.includes('|')) {
          const [callId, itemId] = tc.id.split('|')
          if (!callId || callId.length > 64 || !itemId || !itemId.startsWith('fc_') || itemId.length > 64) {
            errors.push(`OpenAI Responses toolCall.id 不合规: ${tc.id}`)
          }
        }
      }
    } else if (msg.role === 'toolResult') {
      if (!expectedToolIds || !expectedToolIds.has(msg.toolCallId)) {
        errors.push(`消息 #${i} 出现孤立 toolResult: ${msg.toolCallId}`)
      } else {
        expectedToolIds.delete(msg.toolCallId)
        if (expectedToolIds.size === 0) expectedToolIds = null
      }
    } else if (msg.role === 'user') {
      if (expectedToolIds && expectedToolIds.size > 0) {
        errors.push(`消息 #${i} (user) 打断了未闭合的 toolCall: ${[...expectedToolIds].join(',')}`)
      }
    } else if (msg.role === 'system') {
      if (expectedToolIds && expectedToolIds.size > 0) {
        errors.push(`消息 #${i} (system) 被非法插入 toolCall 与 toolResult 之间`)
      }
    }
  }

  if (expectedToolIds && expectedToolIds.size > 0) {
    errors.push(`消息尾存在未闭合的 toolCall: ${[...expectedToolIds].join(',')}`)
  }
  return errors
}

/** 构造用于 UI 提示的助手消息纯文本预览 */
export function extractAssistantText(msg: AssistantMessage): string {
  return msg.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
}
