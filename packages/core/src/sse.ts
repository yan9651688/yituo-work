/**
 * 零依赖 SSE（Server-Sent Events）增量流解析器
 * 正确处理任意 TCP/fetch chunk 切分、多行 data:、CRLF、event 名称及 AbortSignal 即时中断。
 */

export interface SseEvent {
  event: string
  data: string
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent, void, unknown> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent = ''
  let dataLines: string[] = []

  const flushEvent = (): SseEvent | undefined => {
    if (dataLines.length === 0 && !currentEvent) return undefined
    const payload = dataLines.join('\n')
    const evt: SseEvent = {
      event: currentEvent || 'message',
      data: payload,
    }
    currentEvent = ''
    dataLines = []
    return evt
  }

  try {
    while (true) {
      if (signal?.aborted) break
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex !== -1) {
        let line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)

        if (line === '') {
          const evt = flushEvent()
          if (evt) yield evt
        } else if (line.startsWith(':')) {
          // SSE 注释/心跳行忽略
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          const raw = line.slice(5)
          dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw)
        }
        newlineIndex = buffer.indexOf('\n')
      }
    }

    // 处理末尾无换行残余数据
    buffer += decoder.decode()
    if (buffer.trim().length > 0) {
      const trailingLines = buffer.split(/\r?\n/)
      for (const line of trailingLines) {
        if (line.startsWith('event:')) currentEvent = line.slice(6).trim()
        else if (line.startsWith('data:')) {
          const raw = line.slice(5)
          dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw)
        }
      }
    }
    const finalEvt = flushEvent()
    if (finalEvt) yield finalEvt
  } finally {
    try {
      await reader.cancel()
    } catch {
      // 流可能已关闭
    }
  }
}
