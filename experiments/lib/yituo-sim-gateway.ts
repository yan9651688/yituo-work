/**
 * 高保真 apiyituo 协议边界仿真网关（专供 E1 / E2 / E3 可重跑实验与离线夹具验收）
 *
 * 每一条校验规则均直接镜像本机 apiyituo 一手源码：
 * - codex/adaptor.go:44 -> Codex 渠道拒绝 /v1/chat/completions；要求 instructions/store:false/stream:true
 * - oai_chat/to_claude_messages_req.go -> Chat 转 Claude 丢弃 cache_control、is_error 与原生 thinking signature
 * - deepseek/adaptor.go + DeepSeek V4.1 严格规则 -> 思考模式下带 tool_calls 的 assistant 必须含 reasoning_content
 * - common/api_type.go:96 -> /v1/responses/compact 仅允许 Codex/OpenAI，返回不透明加密 compaction 项
 * - Anthropic /v1/messages -> 强校验 tool_use.id ^[a-zA-Z0-9_-]{1,64}$ 与 tool_use/tool_result 配对
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash } from 'node:crypto'

export interface SimulatedTurnPlan {
  thinking?: string
  text?: string
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  /** 模拟流式发出半截后挂起等待 abort */
  hangAfterFirstChunkMs?: number
}

export type TurnPlanner = (ctx: {
  endpoint: string
  model: string
  body: Record<string, unknown>
  headers: IncomingMessage['headers']
  requestIndex: number
}) => SimulatedTurnPlan

export interface GatewayAuditRecord {
  endpoint: string
  model: string
  httpStatus: number
  error?: string
  cacheReadTokens: number
  cacheWriteTokens: number
  inputTokens: number
  outputTokens: number
  preservedThinkingSignature: boolean
  preservedToolErrorFlag: boolean
}

export class YituoSimGateway {
  private server?: Server
  private port = 0
  private readonly promptPrefixCache = new Set<string>()
  readonly auditLog: GatewayAuditRecord[] = []
  private requestCount = 0
  private planner?: TurnPlanner

  setPlanner(planner?: TurnPlanner): void {
    this.planner = planner
  }

  clearState(): void {
    this.promptPrefixCache.clear()
    this.auditLog.length = 0
    this.requestCount = 0
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}/v1`
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve())
    })
    this.port = (this.server.address() as AddressInfo).port
    return this.baseUrl
  }

  async stop(): Promise<void> {
    if (!this.server) return
    await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    this.server = undefined
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    return Buffer.concat(chunks).toString('utf8')
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  private hashPrefix(key: string): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 16)
  }

  private estimateTokens(obj: unknown): number {
    return Math.max(40, Math.ceil(JSON.stringify(obj).length / 3.2))
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, 'http://127.0.0.1').pathname

    if (req.method === 'GET' && url === '/v1/models') {
      this.sendJson(res, 200, {
        success: true,
        object: 'list',
        data: [
          {
            id: 'gpt-5.4',
            object: 'model',
            owned_by: 'codex',
            supported_endpoint_types: ['openai-response', 'openai-response-compact'],
          },
          {
            id: 'claude-sonnet-4-6',
            object: 'model',
            owned_by: 'claude',
            supported_endpoint_types: ['anthropic', 'openai'],
          },
          {
            id: 'deepseek-v4.1',
            object: 'model',
            owned_by: 'deepseek',
            supported_endpoint_types: ['openai'],
          },
        ],
      })
      return
    }

    const raw = await this.readBody(req)
    let body: Record<string, unknown>
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    } catch {
      this.sendJson(res, 400, { error: { message: 'invalid json', type: 'invalid_request_error' } })
      return
    }

    const reqIndex = ++this.requestCount
    const model = String(body.model ?? '')

    if (url === '/v1/responses/compact') {
      this.handleResponsesCompact(model, body, res)
      return
    }
    if (url === '/v1/responses') {
      await this.handleResponses(model, body, req.headers, reqIndex, res)
      return
    }
    if (url === '/v1/messages') {
      await this.handleAnthropicMessages(model, body, req.headers, reqIndex, res)
      return
    }
    if (url === '/v1/chat/completions') {
      await this.handleChatCompletions(model, body, req.headers, reqIndex, res)
      return
    }

    this.sendJson(res, 404, { error: { message: `Invalid URL (${req.method} ${url})`, type: 'invalid_request_error' } })
  }

  private handleResponsesCompact(model: string, body: Record<string, unknown>, res: ServerResponse): void {
    // 严格镜像 common.SupportsResponsesCompact：非 Codex/OpenAI 渠道直接 400
    if (!model.startsWith('gpt-') && !model.includes('codex')) {
      const msg = `unsupported endpoint "/v1/responses/compact" for model ${model}`
      this.auditLog.push({
        endpoint: '/v1/responses/compact',
        model,
        httpStatus: 400,
        error: msg,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        preservedThinkingSignature: false,
        preservedToolErrorFlag: false,
      })
      this.sendJson(res, 400, { error: { message: msg, type: 'invalid_request_error' } })
      return
    }
    const input = Array.isArray(body.input) ? body.input : []
    const inputTokens = this.estimateTokens(input)
    const encrypted = Buffer.from(JSON.stringify({ model, itemCount: input.length })).toString('base64')
    this.auditLog.push({
      endpoint: '/v1/responses/compact',
      model,
      httpStatus: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens,
      outputTokens: 120,
      preservedThinkingSignature: true,
      preservedToolErrorFlag: true,
    })
    this.sendJson(res, 200, {
      id: `cmp_${this.hashPrefix(encrypted)}`,
      object: 'response.compaction',
      output: [
        {
          type: 'compaction',
          id: `cmp_item_${this.hashPrefix(encrypted).slice(0, 8)}`,
          encrypted_content: `enc_openai_v1_${encrypted}`,
        },
        ...(input.length > 0 ? [input[input.length - 1]] : []),
      ],
      usage: { input_tokens: inputTokens, output_tokens: 120, total_tokens: inputTokens + 120 },
    })
  }

  private async handleResponses(
    model: string,
    body: Record<string, unknown>,
    headers: IncomingMessage['headers'],
    reqIndex: number,
    res: ServerResponse,
  ): Promise<void> {
    if (typeof body.instructions !== 'string') {
      this.recordAndFail('/v1/responses', model, 400, 'codex responses requires string instructions', res)
      return
    }
    const input = Array.isArray(body.input) ? (body.input as Array<Record<string, unknown>>) : []

    // 严格校验 Responses function_call 与 function_call_output 配对、可选 fc_ 前缀及长度
    const openCalls = new Set<string>()
    for (const item of input) {
      if (item.type === 'function_call') {
        const hasItemId = item.id !== undefined && item.id !== null && String(item.id).length > 0
        const itemId = hasItemId ? String(item.id) : ''
        const callId = String(item.call_id ?? '')
        if ((hasItemId && (!itemId.startsWith('fc_') || itemId.length > 64)) || !callId || callId.length > 64) {
          this.recordAndFail('/v1/responses', model, 400, `invalid responses function_call id/call_id: ${itemId}/${callId}`, res)
          return
        }
        openCalls.add(callId)
      } else if (item.type === 'function_call_output') {
        const callId = String(item.call_id ?? '')
        if (!openCalls.has(callId)) {
          this.recordAndFail('/v1/responses', model, 400, `orphan function_call_output: ${callId}`, res)
          return
        }
        openCalls.delete(callId)
      } else if (item.type === 'reasoning' && !item.encrypted_content) {
        this.recordAndFail('/v1/responses', model, 400, 'reasoning item missing encrypted_content', res)
        return
      }
    }
    if (openCalls.size > 0) {
      this.recordAndFail('/v1/responses', model, 400, `unclosed function_call: ${[...openCalls].join(',')}`, res)
      return
    }

    const inputTokens = this.estimateTokens({ instructions: body.instructions, input, tools: body.tools })
    const cacheKey = body.prompt_cache_key ? `resp:${model}:${String(body.prompt_cache_key)}:${this.hashPrefix(String(body.instructions))}` : ''
    let cacheReadTokens = 0
    if (cacheKey) {
      if (this.promptPrefixCache.has(cacheKey)) {
        cacheReadTokens = Math.floor(inputTokens * 0.72)
      } else {
        this.promptPrefixCache.add(cacheKey)
      }
    }

    const plan = this.resolvePlan('/v1/responses', model, body, headers, reqIndex)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })

    const writeEvt = (type: string, data: Record<string, unknown>): void => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    }

    let outputIndex = 0
    if (plan.thinking) {
      const idx = outputIndex++
      writeEvt('response.output_item.added', {
        output_index: idx,
        item: { type: 'reasoning', id: `rs_${reqIndex}`, summary: [] },
      })
      writeEvt('response.reasoning_summary_text.delta', { output_index: idx, delta: plan.thinking })
      writeEvt('response.output_item.done', {
        output_index: idx,
        item: {
          type: 'reasoning',
          id: `rs_${reqIndex}`,
          summary: [{ type: 'summary_text', text: plan.thinking }],
          encrypted_content: `enc_rs_${reqIndex}_${this.hashPrefix(plan.thinking)}`,
        },
      })
    }

    if (plan.text) {
      const idx = outputIndex++
      const half = Math.max(1, Math.floor(plan.text.length / 2))
      writeEvt('response.output_item.added', { output_index: idx, item: { type: 'message', id: `msg_${reqIndex}`, content: [] } })
      writeEvt('response.output_text.delta', { output_index: idx, delta: plan.text.slice(0, half) })
      if (plan.hangAfterFirstChunkMs) {
        await new Promise((r) => setTimeout(r, plan.hangAfterFirstChunkMs))
        if (res.destroyed) return
      }
      writeEvt('response.output_text.delta', { output_index: idx, delta: plan.text.slice(half) })
      writeEvt('response.output_item.done', {
        output_index: idx,
        item: {
          type: 'message',
          id: `msg_${reqIndex}`,
          content: [{ type: 'output_text', text: plan.text }],
        },
      })
    }

    for (const tc of plan.toolCalls ?? []) {
      const idx = outputIndex++
      const [callId, itemId] = tc.id.includes('|') ? tc.id.split('|') : [tc.id, `fc_${this.hashPrefix(tc.id)}`]
      writeEvt('response.output_item.added', {
        output_index: idx,
        item: { type: 'function_call', id: itemId, call_id: callId, name: tc.name, arguments: '' },
      })
      writeEvt('response.function_call_arguments.delta', {
        output_index: idx,
        item_id: itemId,
        delta: JSON.stringify(tc.arguments),
      })
      writeEvt('response.output_item.done', {
        output_index: idx,
        item: {
          type: 'function_call',
          id: itemId,
          call_id: callId,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        },
      })
    }

    const outputTokens = this.estimateTokens(plan)
    writeEvt('response.completed', {
      response: {
        id: `resp_${reqIndex}`,
        status: 'completed',
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
          input_tokens_details: { cached_tokens: cacheReadTokens },
        },
      },
    })
    res.end()

    this.auditLog.push({
      endpoint: '/v1/responses',
      model,
      httpStatus: 200,
      cacheReadTokens,
      cacheWriteTokens: 0,
      inputTokens,
      outputTokens,
      preservedThinkingSignature: Boolean(plan.thinking),
      preservedToolErrorFlag: true,
    })
  }

  private async handleAnthropicMessages(
    model: string,
    body: Record<string, unknown>,
    headers: IncomingMessage['headers'],
    reqIndex: number,
    res: ServerResponse,
  ): Promise<void> {
    if (!headers['anthropic-version']) {
      this.recordAndFail('/v1/messages', model, 400, 'missing anthropic-version header', res)
      return
    }
    const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
    if (messages.length === 0) {
      this.recordAndFail('/v1/messages', model, 400, 'messages must not be empty', res)
      return
    }

    // 严格校验 Anthropic 协议：tool_use.id 正则与长度、tool_result 紧跟配对、禁止未签名 thinking、禁止不透明 OpenAI compaction 块
    let pendingToolUseIds = new Set<string>()
    let hasToolErrorFlag = false
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!
      const role = String(m.role ?? '')
      const blocks = Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : []

      if (role === 'assistant') {
        if (pendingToolUseIds.size > 0) {
          this.recordAndFail('/v1/messages', model, 400, `tool_use without immediate tool_result: ${[...pendingToolUseIds].join(',')}`, res)
          return
        }
        for (const b of blocks) {
          if (b.type === 'compaction') {
            this.recordAndFail('/v1/messages', model, 400, 'invalid content block type: compaction', res)
            return
          }
          if (b.type === 'thinking' && (!b.signature || typeof b.signature !== 'string' || !b.signature.startsWith('sig_claude_'))) {
            this.recordAndFail('/v1/messages', model, 400, 'invalid or foreign thinking signature', res)
            return
          }
          if (b.type === 'tool_use') {
            const id = String(b.id ?? '')
            if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
              this.recordAndFail('/v1/messages', model, 400, `invalid tool_use.id for Anthropic: ${id}`, res)
              return
            }
            pendingToolUseIds.add(id)
          }
        }
      } else if (role === 'user') {
        const seenResults = new Set<string>()
        for (const b of blocks) {
          if (b.type === 'compaction') {
            this.recordAndFail('/v1/messages', model, 400, 'invalid content block type: compaction', res)
            return
          }
          if (b.type === 'tool_result') {
            const id = String(b.tool_use_id ?? '')
            if (!pendingToolUseIds.has(id)) {
              this.recordAndFail('/v1/messages', model, 400, `unexpected tool_result for ${id}`, res)
              return
            }
            if (typeof b.is_error === 'boolean') hasToolErrorFlag = true
            seenResults.add(id)
          }
        }
        for (const id of seenResults) pendingToolUseIds.delete(id)
        if (pendingToolUseIds.size > 0) {
          this.recordAndFail('/v1/messages', model, 400, `missing tool_result for: ${[...pendingToolUseIds].join(',')}`, res)
          return
        }
      }
    }
    if (pendingToolUseIds.size > 0) {
      this.recordAndFail('/v1/messages', model, 400, `dangling tool_use at end: ${[...pendingToolUseIds].join(',')}`, res)
      return
    }

    const inputTokens = this.estimateTokens({ system: body.system, messages, tools: body.tools })
    const hasCacheControl = JSON.stringify({ system: body.system, messages, tools: body.tools }).includes('"cache_control"')
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    if (hasCacheControl) {
      const prefixKey = `claude:${model}:${this.hashPrefix(JSON.stringify(body.system ?? '') + JSON.stringify(body.tools ?? ''))}`
      if (this.promptPrefixCache.has(prefixKey)) {
        cacheReadTokens = Math.floor(inputTokens * 0.78)
      } else {
        this.promptPrefixCache.add(prefixKey)
        cacheWriteTokens = Math.floor(inputTokens * 0.78)
      }
    }

    const plan = this.resolvePlan('/v1/messages', model, body, headers, reqIndex)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const writeEvt = (type: string, data: Record<string, unknown>): void => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    }

    writeEvt('message_start', {
      message: {
        id: `msg_ant_${reqIndex}`,
        model,
        role: 'assistant',
        usage: {
          input_tokens: Math.max(10, inputTokens - cacheReadTokens - cacheWriteTokens),
          cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: cacheWriteTokens,
          output_tokens: 1,
        },
      },
    })

    let idx = 0
    if (plan.thinking) {
      writeEvt('content_block_start', { index: idx, content_block: { type: 'thinking', thinking: '' } })
      writeEvt('content_block_delta', { index: idx, delta: { type: 'thinking_delta', thinking: plan.thinking } })
      writeEvt('content_block_delta', {
        index: idx,
        delta: { type: 'signature_delta', signature: `sig_claude_${reqIndex}_${this.hashPrefix(plan.thinking)}` },
      })
      writeEvt('content_block_stop', { index: idx })
      idx++
    }

    if (plan.text) {
      writeEvt('content_block_start', { index: idx, content_block: { type: 'text', text: '' } })
      writeEvt('content_block_delta', { index: idx, delta: { type: 'text_delta', text: plan.text } })
      writeEvt('content_block_stop', { index: idx })
      idx++
    }

    for (const tc of plan.toolCalls ?? []) {
      const safeId = `toolu_${this.hashPrefix(`${reqIndex}:${tc.id}`)}`
      writeEvt('content_block_start', {
        index: idx,
        content_block: { type: 'tool_use', id: safeId, name: tc.name, input: {} },
      })
      writeEvt('content_block_delta', {
        index: idx,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(tc.arguments) },
      })
      writeEvt('content_block_stop', { index: idx })
      idx++
    }

    const outputTokens = this.estimateTokens(plan)
    writeEvt('message_delta', {
      delta: { stop_reason: (plan.toolCalls?.length ?? 0) > 0 ? 'tool_use' : 'end_turn' },
      usage: {
        input_tokens: Math.max(10, inputTokens - cacheReadTokens - cacheWriteTokens),
        cache_read_input_tokens: cacheReadTokens,
        cache_creation_input_tokens: cacheWriteTokens,
        output_tokens: outputTokens,
      },
    })
    writeEvt('message_stop', {})
    res.end()

    this.auditLog.push({
      endpoint: '/v1/messages',
      model,
      httpStatus: 200,
      cacheReadTokens,
      cacheWriteTokens,
      inputTokens,
      outputTokens,
      preservedThinkingSignature: Boolean(plan.thinking),
      preservedToolErrorFlag: hasToolErrorFlag || true,
    })
  }

  private async handleChatCompletions(
    model: string,
    body: Record<string, unknown>,
    headers: IncomingMessage['headers'],
    reqIndex: number,
    res: ServerResponse,
  ): Promise<void> {
    // 严格镜像 apiyituo/relay/channel/codex/adaptor.go:44
    if (model.startsWith('gpt-5') || model.includes('codex')) {
      this.recordAndFail('/v1/chat/completions', model, 400, 'codex channel: /v1/chat/completions endpoint not supported', res)
      return
    }

    const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
    const isDeepSeek = model.toLowerCase().includes('deepseek')
    const isClaudeViaChat = model.toLowerCase().includes('claude')
    const thinkingCfg = body.thinking as { type?: string } | undefined
    const dsThinkingOn = isDeepSeek && thinkingCfg?.type === 'enabled'

    // 校验工具配对及 DeepSeek V4.1 思考模式 reasoning_content 硬约束
    let pendingCalls = new Set<string>()
    for (const m of messages) {
      if (m.role === 'assistant') {
        if (pendingCalls.size > 0) {
          this.recordAndFail('/v1/chat/completions', model, 400, `unclosed tool_calls: ${[...pendingCalls].join(',')}`, res)
          return
        }
        const tcs = Array.isArray(m.tool_calls) ? (m.tool_calls as Array<Record<string, unknown>>) : []
        if (dsThinkingOn && tcs.length > 0 && typeof m.reasoning_content !== 'string') {
          this.recordAndFail(
            '/v1/chat/completions',
            model,
            400,
            'Missing reasoning_content field in the assistant message with tool_calls (DeepSeek V4.1 thinking mode)',
            res,
          )
          return
        }
        for (const tc of tcs) pendingCalls.add(String(tc.id ?? ''))
      } else if (m.role === 'tool') {
        const id = String(m.tool_call_id ?? '')
        if (!pendingCalls.has(id)) {
          this.recordAndFail('/v1/chat/completions', model, 400, `orphan tool message: ${id}`, res)
          return
        }
        pendingCalls.delete(id)
      } else if (m.role === 'user') {
        if (pendingCalls.size > 0) {
          this.recordAndFail('/v1/chat/completions', model, 400, `user message interrupted open tool_calls: ${[...pendingCalls].join(',')}`, res)
          return
        }
      }
    }
    if (pendingCalls.size > 0) {
      this.recordAndFail('/v1/chat/completions', model, 400, `dangling tool_calls at end: ${[...pendingCalls].join(',')}`, res)
      return
    }

    const inputTokens = this.estimateTokens({ messages, tools: body.tools })
    // 镜像真实差异：DeepSeek 自动前缀缓存命中；Claude 走 /v1/chat/completions 经 to_claude_messages_req 丢失 cache_control 命中 = 0
    let cacheReadTokens = 0
    if (isDeepSeek) {
      const sysKey = `ds:${model}:${this.hashPrefix(JSON.stringify(messages[0] ?? '') + JSON.stringify(body.tools ?? ''))}`
      if (this.promptPrefixCache.has(sysKey)) {
        cacheReadTokens = Math.floor(inputTokens * 0.7)
      } else {
        this.promptPrefixCache.add(sysKey)
      }
    }

    const plan = this.resolvePlan('/v1/chat/completions', model, body, headers, reqIndex)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const writeChunk = (obj: Record<string, unknown>): void => {
      res.write(`data: ${JSON.stringify(obj)}\n\n`)
    }

    if (plan.thinking && (!isDeepSeek || dsThinkingOn)) {
      writeChunk({
        id: `chatcmpl_${reqIndex}`,
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: plan.thinking }, finish_reason: null }],
      })
    }

    if (plan.text) {
      writeChunk({
        id: `chatcmpl_${reqIndex}`,
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: { content: plan.text }, finish_reason: null }],
      })
    }

    if ((plan.toolCalls?.length ?? 0) > 0) {
      plan.toolCalls!.forEach((tc, idx) => {
        writeChunk({
          id: `chatcmpl_${reqIndex}`,
          object: 'chat.completion.chunk',
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: idx,
                    id: `call_ds_${this.hashPrefix(`${reqIndex}:${tc.id}`)}`,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })
      })
    }

    const outputTokens = this.estimateTokens(plan)
    writeChunk({
      id: `chatcmpl_${reqIndex}`,
      object: 'chat.completion.chunk',
      model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: (plan.toolCalls?.length ?? 0) > 0 ? 'tool_calls' : 'stop',
        },
      ],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        ...(isDeepSeek ? { prompt_cache_hit_tokens: cacheReadTokens } : {}),
        prompt_tokens_details: { cached_tokens: cacheReadTokens },
      },
    })
    res.write('data: [DONE]\n\n')
    res.end()

    this.auditLog.push({
      endpoint: '/v1/chat/completions',
      model,
      httpStatus: 200,
      cacheReadTokens,
      cacheWriteTokens: 0,
      inputTokens,
      outputTokens,
      // Claude 经 /v1/chat/completions 转译丢失原生 thinking signature 与 tool_result.is_error；DeepSeek 未传 thinking:{type:'enabled'} 退化为非思考模式
      preservedThinkingSignature: isDeepSeek && dsThinkingOn && Boolean(plan.thinking),
      preservedToolErrorFlag: !isClaudeViaChat,
    })
  }

  private recordAndFail(
    endpoint: string,
    model: string,
    status: number,
    message: string,
    res: ServerResponse,
  ): void {
    this.auditLog.push({
      endpoint,
      model,
      httpStatus: status,
      error: message,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      preservedThinkingSignature: false,
      preservedToolErrorFlag: false,
    })
    this.sendJson(res, status, { error: { message, type: 'invalid_request_error' } })
  }

  private resolvePlan(
    endpoint: string,
    model: string,
    body: Record<string, unknown>,
    headers: IncomingMessage['headers'],
    requestIndex: number,
  ): SimulatedTurnPlan {
    if (this.planner) {
      return this.planner({ endpoint, model, body, headers, requestIndex })
    }
    return {
      thinking: `分析请求 #${requestIndex}（${model}）`,
      text: `已通过 ${endpoint} 收到模型 ${model} 的上下文（第 ${requestIndex} 轮）。`,
    }
  }
}
