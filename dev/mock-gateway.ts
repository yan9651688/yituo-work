/**
 * 易拓·Work 开发与 Playwright E2E 专用模拟易拓网关
 * 完整覆盖：
 * - RFC 8628 设备流（POST /api/app-auth/device、POST /api/app-auth/token，自动在首次轮询后批准）
 * - 实时定价接口（GET /api/pricing，含多分组折扣倍率）
 * - 多令牌分组模型池（主令牌返回 gpt-5.4 / claude-sonnet-4-6；扩展令牌返回 deepseek-v4.1 / deepseek-v4.1-flash 及 glm-5.3 / kimi-k3.1-pro / qwen4-max）
 * - 三厂商原生流式端点（/v1/responses、/v1/messages、/v1/chat/completions），可驱动真实本地工具修改文件与跑命令
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

function planForRequest(serialized: string): string {
  const plan = serialized.includes('审查导出规则')
    ? '只读 export-policy.md，核对金额精度和取整规则。'
    : '给出路由模块的验证方案，覆盖缓存与冷却逻辑。'
  return JSON.stringify({ executor: 'worker', plan, access: 'read', verify: 'none', maxTurns: 4 })
}

export class MockYituoDesktopServer {
  private server?: Server
  private port = 0
  private deviceGrants = new Map<string, { appId: string; pollCount: number }>()
  private seq = 0
  readonly requests: { model: string; body: Record<string, unknown> }[] = []
  pausePlanner?: Promise<void>
  pauseModels?: Promise<void>
  modelRequests = 0

  constructor(private readonly expectedTestKey?: string) {}

  get origin(): string {
    return `http://127.0.0.1:${this.port}`
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req, res)
    })
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve())
    })
    this.port = (this.server.address() as AddressInfo).port
    return this.origin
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

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, 'http://127.0.0.1').pathname

    if (req.method === 'POST' && url === '/api/app-auth/device') {
      const body = JSON.parse((await this.readBody(req)) || '{}') as { app_id?: string }
      const devCode = `dev_e2e_${++this.seq}`
      const userCode = 'YT26-WORK'
      this.deviceGrants.set(devCode, { appId: body.app_id || 'yituo-work', pollCount: 0 })
      this.sendJson(res, 200, {
        success: true,
        message: '',
        data: {
          device_code: devCode,
          user_code: userCode,
          verification_uri: `${this.origin}/app-authorize`,
          verification_uri_complete: `${this.origin}/app-authorize?code=${userCode}`,
          expires_in: 600,
          interval: 1,
        },
      })
      return
    }

    if (req.method === 'POST' && url === '/api/app-auth/token') {
      const body = JSON.parse((await this.readBody(req)) || '{}') as { device_code?: string }
      const slot = this.deviceGrants.get(body.device_code || '')
      if (!slot) {
        this.sendJson(res, 200, { success: false, error: 'invalid_grant', message: '授权无效' })
        return
      }
      slot.pollCount++
      if (slot.pollCount < 2) {
        this.sendJson(res, 200, {
          success: false,
          error: 'authorization_pending',
          message: '等待确认',
          interval: 1,
        })
        return
      }
      this.deviceGrants.delete(body.device_code || '')
      this.sendJson(res, 200, {
        success: true,
        message: '',
        data: {
          api_key: 'sk-e2e-primary-0001',
          base_url: `${this.origin}/v1`,
          group: 'default',
          app_id: slot.appId,
          user: { id: 101, username: 'work-demo', display_name: 'Root User' },
        },
      })
      return
    }

    if (req.method === 'GET' && url === '/api/pricing') {
      this.sendJson(res, 200, {
        success: true,
        group_ratio: { default: 1.0, 'deepseek-cn': 0.5 },
        data: [
          { model_name: 'gpt-5.4', quota_type: 0, model_ratio: 1.25, completion_ratio: 4, cache_ratio: 0.1 },
          { model_name: 'claude-sonnet-4-6', quota_type: 0, model_ratio: 1.5, completion_ratio: 5, cache_ratio: 0.1 },
          { model_name: 'deepseek-v4.1', quota_type: 0, model_ratio: 0.14, completion_ratio: 3, cache_ratio: 0.1 },
          { model_name: 'deepseek-v4.1-flash', quota_type: 0, model_ratio: 0.05, completion_ratio: 2, cache_ratio: 0.1 },
        ],
      })
      return
    }

    if (req.method === 'GET' && url === '/v1/models') {
      this.modelRequests++
      if (this.pauseModels) await this.pauseModels
      if (res.destroyed) return
      const auth = String(req.headers.authorization ?? '')
      if (auth.includes('sk-ext-deepseek')) {
        this.sendJson(res, 200, {
          success: true,
          object: 'list',
          data: [
            { id: 'deepseek-v4.1', owned_by: 'deepseek', supported_endpoint_types: ['openai'] },
            { id: 'deepseek-v4.1-flash', owned_by: 'deepseek', supported_endpoint_types: ['openai'] },
            { id: 'glm-5.3', owned_by: 'openai', supported_endpoint_types: ['openai', 'openai-response'] },
            { id: 'kimi-k3.1-pro', owned_by: 'openai', supported_endpoint_types: ['openai', 'openai-response'] },
            { id: 'qwen4-max', owned_by: 'openai', supported_endpoint_types: ['openai', 'openai-response'] },
          ],
        })
        return
      }
      this.sendJson(res, 200, {
        success: true,
        object: 'list',
        data: [
          { id: 'gpt-5.4', owned_by: 'codex', supported_endpoint_types: ['openai-response', 'openai-response-compact'] },
          { id: 'claude-sonnet-4-6', owned_by: 'claude', supported_endpoint_types: ['anthropic', 'openai'] },
          ...(auth.includes('sk-e2e-mixed') ? [
            { id: 'deepseek-v4.1', owned_by: 'deepseek', supported_endpoint_types: ['openai'] },
            { id: 'deepseek-v4.1-flash', owned_by: 'deepseek', supported_endpoint_types: ['openai'] },
          ] : []),
        ],
      })
      return
    }

    const raw = await this.readBody(req)
    const body = JSON.parse(raw || '{}') as Record<string, unknown>
    const model = String(body.model ?? '')
    const serialized = raw
    if (model && this.expectedTestKey && req.headers.authorization !== 'Bearer ' + this.expectedTestKey &&
        req.headers['x-api-key'] !== this.expectedTestKey) {
      this.sendJson(res, 401, { error: '模拟连接不匹配' })
      return
    }
    if (model) this.requests.push({ model, body })
    if (this.pausePlanner && serialized.includes('规划大脑（Architect）')) {
      await this.pausePlanner
      if (res.destroyed) return
    }

    if (url === '/v1/responses') {
      this.serveResponses(model, body, serialized, res)
      return
    }
    if (url === '/v1/messages') {
      this.serveAnthropic(model, body, serialized, res)
      return
    }
    if (url === '/v1/chat/completions') {
      this.serveDeepSeekChat(req, model, body, serialized, res)
      return
    }

    this.sendJson(res, 404, { error: { message: `Not found: ${url}` } })
  }

  private extractUserText(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    const chunks: string[] = []
    for (const part of content) {
      if (part && typeof part === 'object') {
        const text = (part as { text?: unknown }).text
        if (typeof text === 'string') chunks.push(text)
      }
    }
    return chunks.join('\n')
  }

  private extractAttachmentNames(text: string): string[] {
    const names: string[] = []
    const re = /<attachment\s+name="([^"]+)"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m[1] && !names.includes(m[1])) names.push(m[1])
    }
    return names
  }

  private serveResponses(model: string, body: Record<string, unknown>, serialized: string, res: ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const emit = (type: string, data: Record<string, unknown>): void => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    }
    const idx = ++this.seq
    if (serialized.includes('规划大脑（Architect）')) {
      const plan = planForRequest(serialized)
      emit('response.output_item.added', {
        output_index: 0,
        item: { type: 'message', id: `msg_plan_${idx}`, role: 'assistant', status: 'in_progress', content: [] },
      })
      emit('response.output_text.delta', { output_index: 0, item_id: `msg_plan_${idx}`, delta: plan })
      emit('response.output_item.done', {
        output_index: 0,
        item: {
          type: 'message',
          id: `msg_plan_${idx}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: plan }],
        },
      })
      emit('response.completed', {
        response: {
          id: `resp_plan_${idx}`,
          status: 'completed',
          usage: { input_tokens: 180, output_tokens: 58, total_tokens: 238 },
        },
      })
      res.end()
      return
    }
    const hasEdited = serialized.includes('已修改 src/app.ts') || serialized.includes('已写入 src/app.ts')

    // 提取最新一条 user 消息，用于精准识别附件与当前轮次意图
    const inputItems = Array.isArray(body.input) ? (body.input as Array<Record<string, unknown>>) : []
    let lastUserText = ''
    let lastUserImageCount = 0
    for (let i = inputItems.length - 1; i >= 0; i--) {
      const item = inputItems[i]
      if (item?.role === 'user') {
        lastUserText = this.extractUserText(item.content)
        const content = item.content
        if (Array.isArray(content)) {
          for (const part of content) {
            if (part && typeof part === 'object' && (part as { type?: string }).type === 'input_image') {
              lastUserImageCount++
            }
          }
        }
        break
      }
    }
    const lastUserAttNames = this.extractAttachmentNames(lastUserText)

    if (serialized.includes('修复 src/app.ts') && !hasEdited) {
      const reasoningText = '定位 src/app.ts 中的乘法缺陷并执行精确修改。'
      const editArgs = JSON.stringify({
        path: 'src/app.ts',
        oldText: 'return a * b + 1',
        newText: 'return a * b',
      })
      emit('response.output_item.added', {
        output_index: 0,
        item: { type: 'reasoning', id: `rs_${idx}`, summary: [] },
      })
      emit('response.reasoning_summary_text.delta', {
        output_index: 0,
        item_id: `rs_${idx}`,
        delta: reasoningText,
      })
      emit('response.output_item.done', {
        output_index: 0,
        item: {
          type: 'reasoning',
          id: `rs_${idx}`,
          summary: [{ type: 'summary_text', text: reasoningText }],
          encrypted_content: `enc_rs_${idx}`,
        },
      })
      emit('response.output_item.added', {
        output_index: 1,
        item: {
          type: 'function_call',
          id: `fc_edit_${idx}`,
          call_id: `call_edit_${idx}`,
          name: 'edit',
          arguments: '',
        },
      })
      emit('response.function_call_arguments.delta', {
        output_index: 1,
        item_id: `fc_edit_${idx}`,
        delta: editArgs,
      })
      emit('response.output_item.done', {
        output_index: 1,
        item: {
          type: 'function_call',
          id: `fc_edit_${idx}`,
          call_id: `call_edit_${idx}`,
          name: 'edit',
          arguments: editArgs,
        },
      })
      emit('response.completed', {
        response: {
          id: `resp_${idx}`,
          status: 'completed',
          usage: { input_tokens: 460, output_tokens: 72, total_tokens: 532, input_tokens_details: { cached_tokens: 0 } },
        },
      })
      res.end()
      return
    }

    const replyText = serialized.includes('中断后切回 Codex')
      ? 'Codex 已在工具中断后无缝接力，上下文与历史补丁全部完整。'
      : lastUserImageCount > 0 || lastUserAttNames.length > 0
        ? `Codex (${model}) 已收到 ${lastUserImageCount} 张图片与附件 [${lastUserAttNames.join(', ')}]，图文与文档链路贯通。`
        : hasEdited
          ? '决定：已修正 src/app.ts 溢出偏移（移除 + 1），右侧 Diff 已实时更新。'
          : `Codex (${model}) 已收到任务并完成处理。`
    emit('response.output_item.added', {
      output_index: 0,
      item: { type: 'message', id: `msg_${idx}`, content: [] },
    })
    emit('response.output_text.delta', {
      output_index: 0,
      item_id: `msg_${idx}`,
      delta: replyText,
    })
    emit('response.output_item.done', {
      output_index: 0,
      item: { type: 'message', id: `msg_${idx}`, content: [{ type: 'output_text', text: replyText }] },
    })
    emit('response.completed', {
      response: {
        id: `resp_${idx}`,
        status: 'completed',
        usage: { input_tokens: 520, output_tokens: 68, total_tokens: 588, input_tokens_details: { cached_tokens: 340 } },
      },
    })
    res.end()
  }

  private serveAnthropic(model: string, body: Record<string, unknown>, serialized: string, res: ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const emit = (type: string, data: Record<string, unknown>): void => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    }
    const idx = ++this.seq
    const estimate = serialized.includes('极简成本评估器')
    const summary = serialized.includes('你是编码工作台的上下文压缩器')
    if (estimate || summary || serialized.includes('规划大脑（Architect）')) {
      const plan = estimate
        ? '{"estimatedOutputTokens":760,"estimatedTurns":2,"reason":"核对账单"}'
        : summary
          ? '## 目标\n复核结算金额。\n## 已拍板决策\n按四舍五入计算。\n## 已改动与已读文件\n无\n## 当前进度与未解问题\n已核对前 26 批。'
          : planForRequest(serialized)
      emit('message_start', {
        message: {
          id: `msg_plan_${idx}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          usage: { input_tokens: 180, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
        },
      })
      emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: plan } })
      emit('content_block_stop', { index: 0 })
      emit('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { input_tokens: 180, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 58 },
      })
      emit('message_stop', {})
      res.end()
      return
    }
    const msgs = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
    let lastUserText = ''
    let lastUserImageCount = 0
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]
      if (m?.role === 'user') {
        lastUserText = this.extractUserText(m.content)
        if (Array.isArray(m.content)) {
          for (const part of m.content) {
            if (part && typeof part === 'object' && (part as { type?: string }).type === 'image') {
              lastUserImageCount++
            }
          }
        }
        break
      }
    }
    const lastUserAttNames = this.extractAttachmentNames(lastUserText)
    const text =
      lastUserImageCount > 0 || lastUserAttNames.length > 0
        ? `Claude (${model}) 已收到 ${lastUserImageCount} 张图片与附件 [${lastUserAttNames.join(', ')}]，图文与文档链路贯通。`
        : serialized.includes('src/app.ts')
          ? [
              '决定：Claude 接力复核 src/app.ts 改动无误，逻辑与 **易拓·Work** 工作记忆一致。',
              '',
              '- 目录检查：`src/` 权限正常',
              '- 补丁校验：`multiply(a, b)` 已移除多余偏移',
              '',
              '```bash',
              'ls src 2>/dev/null',
              'node --test',
              '```',
            ].join('\n')
          : `Claude (${model}) 已无缝承接上下文。`

    emit('message_start', {
      message: {
        id: `msg_ant_${idx}`,
        model,
        role: 'assistant',
        usage: { input_tokens: 310, cache_read_input_tokens: 240, cache_creation_input_tokens: 12, output_tokens: 1 },
      },
    })
    emit('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } })
    emit('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: '复核上一棒 Codex 留下的工作记忆与代码补丁。' } })
    emit('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: `sig_claude_${idx}` } })
    emit('content_block_stop', { index: 0 })
    emit('content_block_start', { index: 1, content_block: { type: 'text', text: '' } })
    emit('content_block_delta', { index: 1, delta: { type: 'text_delta', text } })
    emit('content_block_stop', { index: 1 })
    emit('message_delta', {
      delta: { stop_reason: 'end_turn' },
      usage: { input_tokens: 310, cache_read_input_tokens: 240, cache_creation_input_tokens: 12, output_tokens: 64 },
    })
    emit('message_stop', {})
    res.end()
  }

  private serveDeepSeekChat(
    req: IncomingMessage,
    model: string,
    body: Record<string, unknown>,
    serialized: string,
    res: ServerResponse,
  ): void {
    // 严格模拟无视觉 DeepSeek 网关：一旦收到 image_url 或 image 块直接返回 HTTP 400
    if (serialized.includes('"image_url"') || serialized.includes('"type":"image"')) {
      this.sendJson(res, 400, {
        error: { message: 'deepseek does not support image_url content blocks' },
      })
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const emit = (obj: Record<string, unknown>): void => {
      res.write(`data: ${JSON.stringify(obj)}\n\n`)
    }
    const idx = ++this.seq

    // v1.1 极简任务路由器 L1 分类模拟（deepseek-v4.1-flash）
    if (serialized.includes('极简任务路由器')) {
      emit({
        id: `chatcmpl_rt_${idx}`,
        object: 'chat.completion.chunk',
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content: '{"complexity":3,"thinking":"medium","needBrainPlan":false,"reason":"主力编码"}',
            },
            finish_reason: null,
          },
        ],
      })
      emit({
        id: `chatcmpl_rt_${idx}`,
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 110, completion_tokens: 24, total_tokens: 134 },
      })
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // 便宜模型成本精估请求（deepseek-v4.1-flash）
    if (serialized.includes('极简成本评估器')) {
      emit({
        id: `chatcmpl_${idx}`,
        object: 'chat.completion.chunk',
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content: '{"estimatedOutputTokens":760,"estimatedTurns":2,"reason":"单文件精确修复加验证"}',
            },
            finish_reason: null,
          },
        ],
      })
      emit({
        id: `chatcmpl_${idx}`,
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 140,
          completion_tokens: 26,
          total_tokens: 166,
          prompt_cache_hit_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0 },
        },
      })
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // 上下文压缩流式摘要模拟（分片输出，验证过程卡、流式预览与方案 A 归档折叠）
    if (serialized.includes('你是编码工作台的上下文压缩器')) {
      const chunks = [
        '## 目标\n复核结算金额。\n\n',
        '## 已拍板决策\n- 按四舍五入计算。\n\n',
        '## 已改动与已读文件\n本段未涉及文件。\n\n## 当前进度与未解问题\n前 26 批已核对，继续复核剩余批次。',
      ]
      let cursor = 0
      const timer = setInterval(() => {
        if (res.writableEnded) {
          clearInterval(timer)
          return
        }
        if (cursor < chunks.length) {
          emit({
            id: `chatcmpl_cmp_${idx}`,
            object: 'chat.completion.chunk',
            model,
            choices: [
              {
                index: 0,
                delta: { role: cursor === 0 ? 'assistant' : undefined, content: chunks[cursor] },
                finish_reason: null,
              },
            ],
          })
          cursor++
          return
        }
        clearInterval(timer)
        emit({
          id: `chatcmpl_cmp_${idx}`,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 260,
            completion_tokens: 96,
            total_tokens: 356,
            prompt_cache_hit_tokens: 0,
            prompt_tokens_details: { cached_tokens: 0 },
          },
        })
        res.write('data: [DONE]\n\n')
        res.end()
      }, 150)
      req.on('close', () => clearInterval(timer))
      return
    }

    const msgs = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : []
    const lastMsg = msgs[msgs.length - 1]
    let lastUserText = ''
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role === 'user') {
        lastUserText = typeof msgs[i]?.content === 'string' ? (msgs[i]!.content as string) : JSON.stringify(msgs[i]?.content ?? '')
        break
      }
    }

    if (lastUserText.includes('审查导出规则') && lastMsg?.role === 'user') {
      const item = { id: 'chatcmpl_' + idx, object: 'chat.completion.chunk', model }
      const call = { index: 0, id: 'call_policy_' + idx, type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'export-policy.md' }) } }
      emit({ ...item, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null }] })
      emit({ ...item, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 382, completion_tokens: 24, total_tokens: 406 } })
      res.end('data: [DONE]\n\n')
      return
    }

    const alreadyRanBash = serialized.includes('verify-ok')
    if (lastUserText.includes('长命令中断测试') && lastMsg?.role === 'user') {
      emit({
        id: `chatcmpl_${idx}`,
        object: 'chat.completion.chunk',
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              reasoning_content: '启动耗时命令，检验中途停止按钮的立即中止响应。',
              tool_calls: [
                {
                  index: 0,
                  id: `call_ds_slow_${idx}`,
                  type: 'function',
                  function: { name: 'bash', arguments: JSON.stringify({ command: 'echo start-slow && sleep 12 && echo never-reached' }) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })
      emit({
        id: `chatcmpl_${idx}`,
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: 590,
          completion_tokens: 40,
          total_tokens: 630,
          prompt_cache_hit_tokens: 340,
          prompt_tokens_details: { cached_tokens: 340 },
        },
      })
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    if (lastUserText.includes('运行验证') && !alreadyRanBash) {
      emit({
        id: `chatcmpl_${idx}`,
        object: 'chat.completion.chunk',
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              reasoning_content: '由 DeepSeek V4.1 接力执行终端验证命令。',
              tool_calls: [
                {
                  index: 0,
                  id: `call_ds_bash_${idx}`,
                  type: 'function',
                  function: { name: 'bash', arguments: JSON.stringify({ command: 'echo verify-ok' }) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })
      emit({
        id: `chatcmpl_${idx}`,
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: 580,
          completion_tokens: 45,
          total_tokens: 625,
          prompt_cache_hit_tokens: 320,
          prompt_tokens_details: { cached_tokens: 320 },
        },
      })
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    const systemText = msgs
      .filter((m) => m?.role === 'system')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
      .join('\n')
    const hasSharpenSkill = systemText.includes('command="/sharpen"')
    const hasReviewSkill = systemText.includes('command="/review"')
    const hasArchitectPlan = systemText.includes('<architect_plan>')
    const replyText =
      hasArchitectPlan && lastMsg?.role === 'tool' && String(lastMsg.content).includes('保留两位小数')
        ? '按四舍五入保留两位小数。'
        : hasArchitectPlan
        ? '先检查缓存失效后是否重新选模，再核对冷却结束后的恢复顺序。'
        : hasSharpenSkill
        ? `DeepSeek (${model}) 已按 /sharpen 需求深挖规范完成分析：已输出四维拆解与重写提示词。`
        : hasReviewSkill
          ? `DeepSeek (${model}) 已按代码审查 Skill 完成复核：未发现阻塞级回归风险。`
          : lastUserText.includes('带图历史') && serialized.includes('[图片附件：')
            ? `DeepSeek (${model}) 已无损承接带图历史并自动降级图片，HTTP 200 零报错。`
            : lastUserText.includes('崩溃恢复') && serialized.includes('src/app.ts') && alreadyRanBash
              ? `DeepSeek (${model}) 已从恢复后的树状 JSONL 无损承接上下文并继续完成。`
              : alreadyRanBash
                ? `DeepSeek (${model}) 已完成终端验证（verify-ok），跨三厂商接力全绿。`
                : `DeepSeek (${model}) 已完成回复。`

    emit({
      id: `chatcmpl_${idx}`,
      object: 'chat.completion.chunk',
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            reasoning_content: '核对完整上下文后给出最终结论。',
            content: replyText,
          },
          finish_reason: null,
        },
      ],
    })
    emit({
      id: `chatcmpl_${idx}`,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 610,
        completion_tokens: 55,
        total_tokens: 665,
        prompt_cache_hit_tokens: 410,
        prompt_tokens_details: { cached_tokens: 410 },
      },
    })
    res.write('data: [DONE]\n\n')
    res.end()
  }
}
