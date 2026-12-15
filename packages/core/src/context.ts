import {
  estimateMessagesTokens,
  type AssistantMessage,
  type CanonicalMessage,
  type ModelDescriptor,
  type ToolResultMessage,
} from './types'

export function requestsReadOnly(text: string): boolean {
  if (!/只读|read[ -]only/i.test(text)) return false
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, ' ')
  return /(?:^|[。！？!?，,；;\n])[ \t]*(?:只读(?:模式)?|read[ -]only)(?=[ \t]*(?:$|[。！？!?，,；;：:.\r\n]))/i.test(prose)
}

export function previousAssistant(messages: readonly CanonicalMessage[]): AssistantMessage | undefined {
  return messages.findLast((m): m is AssistantMessage =>
    m.role === 'assistant' && m.stopReason !== 'aborted' && m.stopReason !== 'error')
}

function toolIndex(message: ToolResultMessage): string {
  const { path, fullOutputPath, exitCode } = message.details ?? {}
  const target = typeof path === 'string' ? path : ''
  const log = message.toolName === 'bash' && typeof fullOutputPath === 'string' ? ' 日志 ' + fullOutputPath : ''
  const result = typeof exitCode === 'number' ? ' exit=' + exitCode : message.isError ? ' 失败' : message.details?.changed === false ? ' 未改动' : ' 完成'
  return [message.toolName, target, result, log].filter(Boolean).join(' ').slice(0, 360)
}

export function historyBrief(messages: readonly CanonicalMessage[], maxChars = 1400): string {
  const lines: string[] = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'toolResult') {
      lines.push(toolIndex(message))
      continue
    }
    if (message.role === 'assistant' && ['aborted', 'error'].includes(message.stopReason)) continue
    const content = typeof message.content === 'string' ? message.content :
      message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ')
    const files = message.role === 'user' ? message.attachments?.map(a => a.name).join(', ') : ''
    const text = [content, files].filter(Boolean).join(' ').trim().slice(0, 280)
    if (text) lines.push((message.role === 'user' ? '用户 ' : '回复 ') + text)
  }
  const first = lines.shift() ?? ''
  const tail = lines.join('\n').slice(-Math.max(1, maxChars - first.length - 1))
  return [first, tail].filter(Boolean).join('\n').slice(0, maxChars)
}

export function projectRepeatedReads(messages: readonly CanonicalMessage[]): CanonicalMessage[] {
  const result = [...messages]
  const latest = new Map<string, string>()
  let lastShort: { key: string; text: string } | undefined
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user' && message.intent !== 'steer') latest.clear()
    if (message.role === 'assistant') continue
    const previousShort = lastShort
    lastShort = undefined
    if (message.role !== 'toolResult' || message.toolName !== 'read') continue
    const { absolutePath, path, offset = 1, byteOffset = 0 } = message.details ?? {}
    const file = absolutePath ?? path
    if (typeof file !== 'string' || !file) continue
    const key = JSON.stringify([file, offset, byteOffset])
    const block = message.content[0]
    if (message.isError || message.content.length !== 1 || block?.type !== 'text') {
      latest.delete(key)
      continue
    }
    if (block.text.length < 1024) {
      latest.delete(key)
      lastShort = { key, text: block.text }
      if (previousShort?.key === key && previousShort.text === block.text) {
        result[index] = { ...message, content: [{ type: 'text', text: block.text + '\n[内容未变，可继续下一步]' }] }
      }
      continue
    }
    if (latest.get(key) === block.text) {
      result[index] = { ...message, content: [{ type: 'text', text: '[同一位置，内容与前次读取相同]' }] }
    } else {
      latest.set(key, block.text)
    }
  }
  return result
}

export function projectCompletedHistory(
  messages: readonly CanonicalMessage[],
  model: ModelDescriptor,
  delegated = false,
): CanonicalMessage[] {
  const completedHistory = projectRepeatedReads(messages)
  const result: CanonicalMessage[] = []
  for (let i = 0; i < completedHistory.length; i++) {
    const msg = completedHistory[i]!
    if (msg.role === 'system') continue
    if (msg.role === 'assistant') {
      if (msg.stopReason === 'aborted' || msg.stopReason === 'error') continue
      const calls = msg.content.filter(b => b.type === 'toolCall')
      if (calls.length && calls.every(c => c.name === 'write' || c.name === 'edit') &&
          calls.some(c => JSON.stringify(c.arguments).length > 4096)) {
        const receipts = completedHistory.slice(i + 1, i + 1 + calls.length)
        if (receipts.length === calls.length && receipts.every((r, n) =>
          r.role === 'toolResult' && r.toolCallId === calls[n]!.id && r.toolName === calls[n]!.name &&
          !r.isError && typeof r.details?.path === 'string' && r.details.path)) {
          const content = msg.content.filter(b => b.type === 'text')
          for (const receipt of receipts) {
            if (receipt.role === 'toolResult') content.push({ type: 'text', text: '[历史文件操作] ' + toolIndex(receipt) })
          }
          result.push({ ...msg, content, stopReason: 'stop' })
          i += calls.length
          continue
        }
      }
      if (msg.vendor !== model.vendor || msg.model !== model.id || msg.protocol !== model.protocol) {
        const content = msg.content.filter(b => b.type !== 'thinking')
        if (content.length) result.push({ ...msg, content })
        continue
      }
    }
    if (msg.role === 'toolResult' && estimateMessagesTokens([msg]) > (delegated ? 240 : 720)) {
      const text = msg.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
      const limit = delegated ? 320 : 960
      const preview = text.length <= limit ? text :
        text.slice(0, limit / 3) + '\n…\n' + text.slice(-Math.floor(limit * 2 / 3))
      result.push({ ...msg, content: [{ type: 'text', text: '[' + toolIndex(msg) + '，历史节选]\n' + preview }] })
      continue
    }
    result.push(msg)
  }
  if (!delegated || estimateMessagesTokens(result) <= 3000) return result
  let start = result.length
  let total = 0
  for (let i = start - 1; i >= 0; i--) {
    const message = result[i]!
    total += estimateMessagesTokens([message])
    if (total > 2200) break
    if (message.role === 'user' && message.intent !== 'steer') start = i
  }
  const brief = historyBrief(result.slice(0, start), 1100)
  const tail = result.slice(start)
  if (brief) tail.unshift({ role: 'user', content: '[早期对话节选]\n' + brief, timestamp: result[0]?.timestamp ?? 0 })
  return tail
}
