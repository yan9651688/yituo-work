import { describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentEngine,
  buildYituoBrowserLinks,
  compactSessionClientPi,
  createCoreTools,
  discoverModelsForToken,
  emptyUsage,
  estimateMessagesTokens,
  estimateTurnCostLocal,
  evaluateToolApproval,
  fetchYituoPricingCatalog,
  findCompactionCutPoint,
  GlobalMemoryStore,
  inferModelDescriptor,
  refineTurnCostWithCheapModel,
  resolveBashSpawnSpec,
  selectCheapHelperModel,
  SessionStore,
  streamModel,
  transformMessages,
  validateCanonicalProtocolInvariants,
  YituoDeviceAuthClient,
  type ActiveModelBinding,
  type AgentEvent,
  type AttachmentRef,
  type CanonicalMessage,
  type DeviceAuthState,
  type ModelDescriptor,
  type TokenPoolEntry,
  type WireProtocol,
} from '../src/index'

const DUMMY_TOKEN: TokenPoolEntry = {
  id: 'primary',
  label: '默认令牌',
  group: 'default',
  source: 'device-auth',
  apiKey: 'sk-test-token-0001',
  baseUrl: 'https://www.yituohub.si/v1',
}

const CODEX_MODEL: ModelDescriptor = {
  id: 'gpt-5.4',
  displayName: 'gpt-5.4',
  vendor: 'codex',
  protocol: 'openai-responses',
  supportedEndpoints: ['openai-response', 'openai-response-compact'],
  supportsServerCompact: true,
  supportsReasoning: true,
  supportsVision: true,
  contextWindow: 272_000,
  tokenId: 'primary',
  tokenLabel: '默认令牌',
  tokenGroup: 'default',
}

const CLAUDE_MODEL: ModelDescriptor = {
  id: 'claude-sonnet-4-6',
  displayName: 'claude-sonnet-4-6',
  vendor: 'claude',
  protocol: 'anthropic-messages',
  supportedEndpoints: ['anthropic', 'openai'],
  supportsServerCompact: false,
  supportsReasoning: true,
  supportsVision: true,
  contextWindow: 200_000,
  tokenId: 'primary',
  tokenLabel: '默认令牌',
  tokenGroup: 'default',
}

const DEEPSEEK_MODEL: ModelDescriptor = {
  id: 'deepseek-v4.1',
  displayName: 'deepseek-v4.1',
  vendor: 'deepseek',
  protocol: 'deepseek-chat',
  supportedEndpoints: ['openai'],
  supportsServerCompact: false,
  supportsReasoning: true,
  supportsVision: false,
  contextWindow: 128_000,
  tokenId: 'ext-ds',
  tokenLabel: 'DeepSeek 专组',
  tokenGroup: 'deepseek-cn',
}

describe('无头核心解耦边界', () => {
  it('packages/core 源码绝不依赖 electron 或 react/dom', () => {
    const srcDir = join(import.meta.dirname, '../src')
    const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThanOrEqual(8)
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), 'utf8')
      expect(content).not.toMatch(/from\s+['"]electron['"]/)
      expect(content).not.toMatch(/from\s+['"]react['"]/)
      expect(content).not.toMatch(/from\s+['"]@google\/genai['"]/)
      expect(content).not.toMatch(/from\s+['"]@aws-sdk\//)
      // 严禁运行时全量引入 @earendil-works/pi-ai 根入口（仅允许 import type 或子路径按需引入）
      const importStatements = content.match(/^import[\s\S]*?from\s+['"][^'"]+['"]/gm) ?? []
      for (const stmt of importStatements) {
        if (/from\s+['"]@earendil-works\/pi-ai['"]$/.test(stmt)) {
          expect(stmt.startsWith('import type ')).toBe(true)
        }
      }
    }
  })

  it('模型发现器正确识别 Codex / Claude / DeepSeek / 其他国模并过滤 Gemini', () => {
    const gpt54 = inferModelDescriptor({ id: 'gpt-5.4', owned_by: 'codex', supported_endpoint_types: ['openai-response'] }, DUMMY_TOKEN)
    expect(gpt54?.vendor).toBe('codex')
    expect(gpt54?.protocol).toBe('openai-responses')

    const gpt53Codex = inferModelDescriptor({ id: 'gpt-5.3-codex', owned_by: 'openai', supported_endpoint_types: ['openai-response'] }, DUMMY_TOKEN)
    expect(gpt53Codex?.vendor).toBe('codex')
    expect(gpt53Codex?.protocol).toBe('openai-responses')

    const o3 = inferModelDescriptor({ id: 'o3', owned_by: 'openai', supported_endpoint_types: ['openai'] }, DUMMY_TOKEN)
    expect(o3?.vendor).toBe('codex')
    expect(o3?.protocol).toBe('openai-chat')

    const o4Mini = inferModelDescriptor({ id: 'o4-mini', owned_by: 'openai', supported_endpoint_types: ['openai-response'] }, DUMMY_TOKEN)
    expect(o4Mini?.vendor).toBe('codex')
    expect(o4Mini?.protocol).toBe('openai-responses')

    const chatgpt = inferModelDescriptor({ id: 'chatgpt-4o-latest', owned_by: 'openai', supported_endpoint_types: ['openai'] }, DUMMY_TOKEN)
    expect(chatgpt?.vendor).toBe('codex')
    expect(chatgpt?.protocol).toBe('openai-chat')

    const claudeAnthropic = inferModelDescriptor({ id: 'claude-opus-4-6', owned_by: 'claude', supported_endpoint_types: ['anthropic', 'openai'] }, DUMMY_TOKEN)
    expect(claudeAnthropic?.vendor).toBe('claude')
    expect(claudeAnthropic?.protocol).toBe('anthropic-messages')

    const claudeOpenAIOnly = inferModelDescriptor({ id: 'claude-sonnet-4-6', owned_by: 'anthropic', supported_endpoint_types: ['openai'] }, DUMMY_TOKEN)
    expect(claudeOpenAIOnly?.vendor).toBe('claude')
    expect(claudeOpenAIOnly?.protocol).toBe('openai-chat')

    const deepseek = inferModelDescriptor({ id: 'deepseek-v4.1', owned_by: 'deepseek', supported_endpoint_types: ['openai'] }, DUMMY_TOKEN)
    expect(deepseek?.vendor).toBe('deepseek')
    expect(deepseek?.protocol).toBe('deepseek-chat')

    // 国模/其他模型即使 owned_by 为 openai 且声明了 openai-response，也绝不误归入 codex
    for (const otherId of ['glm-5.3', 'kimi-k3.1-pro', 'qwen4-max', 'minimax-m2', 'doubao-seed-2.0', 'grok-4']) {
      const desc = inferModelDescriptor(
        { id: otherId, owned_by: 'openai', supported_endpoint_types: ['openai', 'openai-response'] },
        DUMMY_TOKEN,
      )
      expect(desc).not.toBeNull()
      expect(desc?.vendor).toBe('other')
      expect(desc?.protocol).toBe('openai-chat')
      expect(desc?.supportsServerCompact).toBe(false)
      expect(desc?.supportsVision).toBe(false)
      expect(desc?.contextWindow).toBe(128_000)
    }

    // 带视觉关键词的国模允许视觉输入
    expect(inferModelDescriptor({ id: 'qwen2.5-vl-72b', owned_by: 'openai', supported_endpoint_types: ['openai'] }, DUMMY_TOKEN)?.supportsVision).toBe(true)
    expect(inferModelDescriptor({ id: 'glm-4.5v', owned_by: 'openai', supported_endpoint_types: ['openai'] }, DUMMY_TOKEN)?.supportsVision).toBe(true)

    // 产品约束：持续过滤 Gemini / Gemma / Imagen
    expect(inferModelDescriptor({ id: 'gemini-3.1-pro-preview', owned_by: 'google gemini', supported_endpoint_types: ['gemini'] }, DUMMY_TOKEN)).toBeNull()
    expect(inferModelDescriptor({ id: 'gemma-3-27b', owned_by: 'google', supported_endpoint_types: ['openai'] }, DUMMY_TOKEN)).toBeNull()
    expect(inferModelDescriptor({ id: 'imagen-3', owned_by: 'google', supported_endpoint_types: ['openai'] }, DUMMY_TOKEN)).toBeNull()
  })

  it('discoverModelsForToken 使用 /v1/models 动态拉取并绑定令牌归属，国模不误入 Codex', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: [
            { id: 'gpt-5.4', owned_by: 'codex', supported_endpoint_types: ['openai-response', 'openai-response-compact'] },
            { id: 'claude-sonnet-4-6', owned_by: 'claude', supported_endpoint_types: ['anthropic', 'openai'] },
            { id: 'deepseek-v4.1', owned_by: 'deepseek', supported_endpoint_types: ['openai'] },
            { id: 'glm-5.3', owned_by: 'openai', supported_endpoint_types: ['openai', 'openai-response'] },
            { id: 'kimi-k3.1-pro', owned_by: 'openai', supported_endpoint_types: ['openai', 'openai-response'] },
            { id: 'qwen4-max', owned_by: 'openai', supported_endpoint_types: ['openai', 'openai-response'] },
            { id: 'gemini-2.5-pro', owned_by: 'google gemini', supported_endpoint_types: ['gemini'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    const models = await discoverModelsForToken(DUMMY_TOKEN, mockFetch)
    expect(models.map((m) => m.id)).toEqual([
      'gpt-5.4',
      'claude-sonnet-4-6',
      'deepseek-v4.1',
      'glm-5.3',
      'kimi-k3.1-pro',
      'qwen4-max',
    ])
    expect(models.filter((m) => m.vendor === 'codex').map((m) => m.id)).toEqual(['gpt-5.4'])
    expect(models.filter((m) => m.vendor === 'other').map((m) => [m.id, m.protocol])).toEqual([
      ['glm-5.3', 'openai-chat'],
      ['kimi-k3.1-pro', 'openai-chat'],
      ['qwen4-max', 'openai-chat'],
    ])
    expect(models.every((m) => m.tokenId === 'primary' && m.tokenLabel === '默认令牌')).toBe(true)
  })
})

describe('跨三厂商（Codex / Claude / DeepSeek）消息投影与协议不变量', () => {
  const dirtyHistory: CanonicalMessage[] = [
    { role: 'system', content: 'sys', timestamp: 1 },
    { role: 'user', content: [{ type: 'text', text: '看看这个图和代码' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }], timestamp: 2 },
    {
      role: 'assistant',
      vendor: 'codex',
      protocol: 'openai-responses',
      model: 'gpt-5.4',
      content: [
        { type: 'thinking', thinking: 'codex thought', thinkingSignature: '{"type":"reasoning","id":"rs_1","encrypted_content":"enc"}' },
        { type: 'text', text: '我来读文件', textSignature: 'msg_1' },
        { type: 'toolCall', id: `call_abc|fc_${'x'.repeat(120)}`, name: 'read', arguments: { path: 'a.ts' } },
      ],
      usage: emptyUsage(),
      stopReason: 'toolUse',
      timestamp: 3,
    },
    // 刻意在 toolCall 与 toolResult 之间夹入 system 更新
    { role: 'system', content: 'mid-convo-update', timestamp: 4 },
    {
      role: 'toolResult',
      toolCallId: `call_abc|fc_${'x'.repeat(120)}`,
      toolName: 'read',
      content: [{ type: 'text', text: 'export const x = 1' }],
      isError: false,
      timestamp: 5,
    },
    // 一条被中断的助手轮次（应被过滤）
    {
      role: 'assistant',
      vendor: 'claude',
      protocol: 'anthropic-messages',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'thinking', thinking: 'half', thinkingSignature: 'sig_claude' }],
      usage: emptyUsage(),
      stopReason: 'aborted',
      timestamp: 6,
    },
    // 一条发出工具调用但中断未拿到结果的孤儿 toolCall（应自动补齐 toolResult）
    {
      role: 'assistant',
      vendor: 'deepseek',
      protocol: 'deepseek-chat',
      model: 'deepseek-v4.1',
      content: [
        { type: 'thinking', thinking: 'ds reasoning', thinkingSignature: 'reasoning_content' },
        { type: 'toolCall', id: 'call_orphan:with:bad/chars', name: 'bash', arguments: { command: 'sleep 30' } },
      ],
      usage: emptyUsage(),
      stopReason: 'toolUse',
      timestamp: 7,
    },
  ]

  const targets: Array<{ name: string; model: ModelDescriptor; protocol: WireProtocol }> = [
    { name: '投影至 Codex (openai-responses)', model: CODEX_MODEL, protocol: 'openai-responses' },
    { name: '投影至 Claude (anthropic-messages)', model: CLAUDE_MODEL, protocol: 'anthropic-messages' },
    { name: '投影至 DeepSeek (deepseek-chat)', model: DEEPSEEK_MODEL, protocol: 'deepseek-chat' },
  ]

  for (const target of targets) {
    it(target.name, () => {
      const projected = transformMessages(dirtyHistory, {
        targetModel: target.model,
        targetProtocol: target.protocol,
      })
      const violations = validateCanonicalProtocolInvariants(projected, target.protocol)
      expect(violations).toEqual([])

      // 确认异构思考被剥离、同模型思考被保留
      const assistants = projected.filter((m) => m.role === 'assistant')
      for (const a of assistants) {
        const isSame = a.vendor === target.model.vendor && a.model === target.model.id
        const hasThinking = a.content.some((b) => b.type === 'thinking')
        expect(hasThinking).toBe(isSame)
      }

      // 确认非视觉模型（DeepSeek）将图片安全降级
      const userMsg = projected.find((m) => m.role === 'user')!
      if (!target.model.supportsVision && Array.isArray(userMsg.content)) {
        expect(userMsg.content.some((b) => b.type === 'image')).toBe(false)
      }

      // 确认末尾孤儿 toolCall 获得了合成错误 toolResult
      const last = projected[projected.length - 1]!
      expect(last.role).toBe('toolResult')
      if (last.role === 'toolResult') {
        expect(last.isError).toBe(true)
      }
    })
  }
})

describe('4 个原子工具、截断落盘与审批评估', () => {
  it('read / write / edit / bash 协同工作，大输出自动截断并落盘索引', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-work-tools-'))
    const artifacts = join(dir, '.artifacts')
    try {
      const tools = createCoreTools({ maxLines: 20, maxBytes: 1024 })
      const byName = new Map(tools.map((t) => [t.name, t]))

      const writeRes = await byName.get('write')!.execute('tc_1', {
        path: 'src/demo.ts',
        content: 'export function add(a: number, b: number) {\n  return a - b\n}\n',
      }, { cwd: dir, artifactDir: artifacts })
      expect(writeRes.isError).toBeFalsy()

      const editRes = await byName.get('edit')!.execute('tc_2', {
        path: 'src/demo.ts',
        oldText: 'return a - b',
        newText: 'return a + b',
      }, { cwd: dir, artifactDir: artifacts })
      expect(editRes.isError).toBeFalsy()
      expect(String(editRes.details?.patch)).toContain('-  return a - b')
      expect(String(editRes.details?.patch)).toContain('+  return a + b')
      expect(editRes.details?.firstChangedLine).toBe(2)

      // 大文件读取触发头部截断 + 落盘索引
      const bigContent = Array.from({ length: 80 }, (_, i) => `line-${i + 1}: ${'x'.repeat(20)}`).join('\n')
      writeFileSync(join(dir, 'big.txt'), bigContent, 'utf8')
      const readRes = await byName.get('read')!.execute('tc_3', { path: 'big.txt' }, { cwd: dir, artifactDir: artifacts })
      expect(readRes.details?.truncated).toBe(true)
      expect(typeof readRes.details?.fullOutputPath).toBe('string')
      expect(existsSync(String(readRes.details?.fullOutputPath))).toBe(true)

      // bash 大输出触发尾部截断 + 落盘索引
      const bashRes = await byName.get('bash')!.execute(
        'tc_4',
        { command: 'for i in $(seq 1 60); do echo "row-$i-payload-abcdef"; done' },
        { cwd: dir, artifactDir: artifacts },
      )
      expect(bashRes.isError).toBe(false)
      expect(bashRes.details?.truncated).toBe(true)
      expect(bashRes.content[0]!.type === 'text' && bashRes.content[0]!.text).toContain('row-60')
      expect(existsSync(String(bashRes.details?.fullOutputPath))).toBe(true)

      // 审批档位校验
      expect(evaluateToolApproval('auto-workspace-write', 'edit', { path: 'src/demo.ts' }, dir).needsApproval).toBe(false)
      expect(evaluateToolApproval('auto-workspace-write', 'edit', { path: '/etc/hosts' }, dir).needsApproval).toBe(true)
      expect(evaluateToolApproval('ask-write-and-bash', 'write', { path: 'src/demo.ts' }, dir).needsApproval).toBe(true)
      expect(evaluateToolApproval('auto-workspace-write', 'bash', { command: 'rm -rf /tmp/foo' }, dir).needsApproval).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('树状 JSONL 会话存储、崩溃恢复与双层记忆', () => {
  it('支持原地分叉、崩溃半行容错恢复、不切断 toolResult 的安全压缩切点与全局记忆双模式', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-work-session-'))
    try {
      const file = join(dir, 'session.jsonl')
      const store = SessionStore.create(file, dir, { title: '测试线程' })
      const u1 = store.appendMessage({ role: 'user', content: '第一步', timestamp: 1 })
      const a1 = store.appendMessage({
        role: 'assistant',
        vendor: 'codex',
        protocol: 'openai-responses',
        model: 'gpt-5.4',
        content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }],
        usage: emptyUsage(),
        stopReason: 'toolUse',
        timestamp: 2,
      })
      store.appendMessage({
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read',
        content: [{ type: 'text', text: 'content-a' }],
        isError: false,
        details: { path: 'a.ts' },
        timestamp: 3,
      })
      store.appendModelChange('claude', 'claude-sonnet-4-6', 'primary', '默认令牌')
      store.appendMessage({ role: 'user', content: '第二步', timestamp: 4 })

      // 验证压缩切点绝不会落在 toolResult 上
      const cut = findCompactionCutPoint(store.getPathToLeaf(), 10)
      expect(cut).not.toBeNull()
      expect(cut!.keptEntries[0]!.message.role).not.toBe('toolResult')

      // 分叉测试
      store.branch(u1.id)
      const alt = store.appendMessage({ role: 'user', content: '分叉分支', timestamp: 5 })
      expect(store.getPathToLeaf().map((e) => e.id)).toEqual([u1.id, alt.id])
      expect(a1.parentId).toBe(u1.id)

      // 模拟崩溃时末尾落盘半截 JSON 行
      appendFileSync(file, '{"type":"message","id":"broken","parentId":', 'utf8')
      const recovered = SessionStore.open(file)
      expect(recovered.loadStats.corruptedLinesSkipped).toBe(1)
      expect(recovered.currentLeafId).toBe(alt.id)

      // 全局记忆双模式验证
      const mem = new GlobalMemoryStore(join(dir, 'global-memory.json'), 'confirm')
      const pending = mem.record({ scope: 'global', category: 'preference', content: '优先用中文写注释' })
      expect(pending.status).toBe('pending')
      expect(mem.list()).toHaveLength(0)
      mem.approve(pending.id)
      expect(mem.list()).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('易拓 RFC 8628 设备授权客户端（YITUO_APP_AUTH_AGENT.md 验收条款）', () => {
  it('buildYituoBrowserLinks 正确生成顶层 aff 与单次编码 redirect', () => {
    const links = buildYituoBrowserLinks(
      {
        user_code: 'BCDF-GHJK',
        verification_uri_complete: 'https://www.yituohub.si/app-authorize?code=BCDF-GHJK',
      },
      'https://www.yituohub.si/sign-up?aff=TEAM42',
    )
    expect(links.login).toBe(
      'https://www.yituohub.si/sign-in?aff=TEAM42&redirect=%2Fapp-authorize%3Fcode%3DBCDF-GHJK',
    )
    expect(links.register).toBe(
      'https://www.yituohub.si/sign-up?aff=TEAM42&redirect=%2Fapp-authorize%3Fcode%3DBCDF-GHJK',
    )

    // 校验域名伪造拦截
    expect(() =>
      buildYituoBrowserLinks({
        user_code: 'BCDF-GHJK',
        verification_uri_complete: 'https://evil.example/app-authorize?code=BCDF-GHJK',
      }),
    ).toThrow()
  })

  it('串行轮询：首次等待、slow_down 增大间隔、先安全保存再更新登录态、device_code 零外泄', async () => {
    const states: DeviceAuthState[] = []
    const sleepLog: number[] = []
    let savedKey = ''
    let tokenCalls = 0
    const openedUrls: string[] = []

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/api/app-auth/device')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              device_code: 'SECRET_DEV_CODE_999',
              user_code: 'ABCD-2345',
              verification_uri: 'https://www.yituohub.si/app-authorize',
              verification_uri_complete: 'https://www.yituohub.si/app-authorize?code=ABCD-2345',
              expires_in: 600,
              interval: 5,
            },
          }),
          { status: 200 },
        )
      }
      tokenCalls++
      if (tokenCalls === 1) {
        return new Response(JSON.stringify({ success: false, error: 'authorization_pending', interval: 5 }), { status: 200 })
      }
      if (tokenCalls === 2) {
        return new Response(JSON.stringify({ success: false, error: 'slow_down', interval: 10 }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            api_key: 'sk-live-grant-key',
            base_url: 'https://www.yituohub.si/v1',
            group: 'default',
            app_id: 'yituo-work',
            user: { id: 7, username: 'alice', display_name: 'Alice' },
          },
        }),
        { status: 200 },
      )
    }

    const client = new YituoDeviceAuthClient(
      { appId: 'yituo-work', appName: '易拓·Work' },
      {
        onState: (s) => states.push(s),
        onSaveGrant: async (grant) => {
          savedKey = grant.apiKey
        },
        openExternal: async (url) => {
          openedUrls.push(url)
        },
        fetchImpl: mockFetch,
        sleepImpl: async (ms) => {
          sleepLog.push(ms)
        },
      },
    )

    await client.start('login')
    await new Promise((r) => setTimeout(r, 30))

    expect(savedKey).toBe('sk-live-grant-key')
    expect(sleepLog).toEqual([5000, 5000, 10000])
    expect(states[states.length - 1]?.phase).toBe('authenticated')
    // 确认 device_code 绝未出现在打开链接或任何 UI 状态里
    expect(JSON.stringify(states)).not.toContain('SECRET_DEV_CODE_999')
    expect(openedUrls.join('')).not.toContain('SECRET_DEV_CODE_999')
  })

  it('连续第 3 次网络失败立即停止，HTTP 429 尊重 Retry-After', async () => {
    const states: DeviceAuthState[] = []
    let tokenAttempts = 0
    const mockFetchNetFail: typeof fetch = async (input) => {
      if (String(input).endsWith('/device')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              device_code: 'DEV_NET',
              user_code: 'WXYZ-6789',
              verification_uri: 'https://www.yituohub.si/app-authorize',
              verification_uri_complete: 'https://www.yituohub.si/app-authorize?code=WXYZ-6789',
              expires_in: 600,
              interval: 5,
            },
          }),
          { status: 200 },
        )
      }
      tokenAttempts++
      throw new Error('ECONNRESET')
    }

    const client = new YituoDeviceAuthClient(
      { appId: 'yituo-work', appName: '易拓·Work' },
      {
        onState: (s) => states.push(s),
        onSaveGrant: async () => undefined,
        fetchImpl: mockFetchNetFail,
        sleepImpl: async () => undefined,
      },
    )
    await client.start('login')
    await new Promise((r) => setTimeout(r, 30))
    expect(tokenAttempts).toBe(3)
    expect(states.at(-1)?.phase).toBe('error')

    // HTTP 429
    const states429: DeviceAuthState[] = []
    const client429 = new YituoDeviceAuthClient(
      { appId: 'yituo-work', appName: '易拓·Work' },
      {
        onState: (s) => states429.push(s),
        onSaveGrant: async () => undefined,
        fetchImpl: async (input) => {
          if (String(input).endsWith('/device')) {
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  device_code: 'DEV_429',
                  user_code: 'WXYZ-6789',
                  verification_uri: 'https://www.yituohub.si/app-authorize',
                  verification_uri_complete: 'https://www.yituohub.si/app-authorize?code=WXYZ-6789',
                  expires_in: 600,
                  interval: 5,
                },
              }),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify({ success: false, message: 'too many requests' }), {
            status: 429,
            headers: { 'Retry-After': '45' },
          })
        },
        sleepImpl: async () => undefined,
      },
    )
    await client429.start('login')
    await new Promise((r) => setTimeout(r, 30))
    const last429 = states429.at(-1)
    expect(last429?.phase).toBe('error')
    if (last429?.phase === 'error') {
      expect(last429.code).toBe('rate_limited')
      expect(last429.retryAfterSeconds).toBe(45)
    }
  })
})

describe('易拓实时定价、单次成本预估与便宜模型路由（deepseek-v4.1-flash）', () => {
  const FLASH_MODEL: ModelDescriptor = {
    id: 'deepseek-v4.1-flash',
    displayName: 'deepseek-v4.1-flash',
    vendor: 'deepseek',
    protocol: 'deepseek-chat',
    supportedEndpoints: ['openai'],
    supportsServerCompact: false,
    supportsReasoning: true,
    supportsVision: false,
    contextWindow: 128_000,
    tokenId: 'ext-ds',
    tokenLabel: 'DeepSeek 专组',
    tokenGroup: 'deepseek-cn',
  }

  it('正确解析 /api/pricing 并自动优先匹配 deepseek-v4.1-flash，且精准区分冷/热缓存与便宜模型精估', async () => {
    const mockPricingFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          success: true,
          group_ratio: { default: 1, 'deepseek-cn': 0.5 },
          data: [
            { model_name: 'claude-sonnet-4-6', quota_type: 0, model_ratio: 1.5, completion_ratio: 5, cache_ratio: 0.1 },
            { model_name: 'deepseek-v4.1-flash', quota_type: 0, model_ratio: 0.07, completion_ratio: 2, cache_ratio: 0.1 },
          ],
        }),
        { status: 200 },
      )

    const catalog = await fetchYituoPricingCatalog('https://www.yituohub.si', mockPricingFetch)
    expect(catalog.source).toBe('live-pricing')
    expect(catalog.ratesByModel['claude-sonnet-4-6']?.inputUsdPer1M).toBeCloseTo(3.0)
    expect(catalog.ratesByModel['deepseek-v4.1-flash']?.inputUsdPer1M).toBeCloseTo(0.14)

    const picked = selectCheapHelperModel([CODEX_MODEL, CLAUDE_MODEL, DEEPSEEK_MODEL, FLASH_MODEL], catalog)
    expect(picked?.id).toBe('deepseek-v4.1-flash')

    const longHistory: CanonicalMessage[] = [
      { role: 'user', content: '重构代码 '.repeat(400), timestamp: 1 },
    ]
    const hotEst = estimateTurnCostLocal({
      model: CLAUDE_MODEL,
      history: longHistory,
      draftText: '请继续修复单测',
      catalog,
      lastAssistantModel: { vendor: 'claude', modelId: 'claude-sonnet-4-6' },
      allModels: [CODEX_MODEL, CLAUDE_MODEL, FLASH_MODEL],
    })
    const coldEst = estimateTurnCostLocal({
      model: CLAUDE_MODEL,
      history: longHistory,
      draftText: '请继续修复单测',
      catalog,
      lastAssistantModel: { vendor: 'codex', modelId: 'gpt-5.4' },
      allModels: [CODEX_MODEL, CLAUDE_MODEL, FLASH_MODEL],
    })
    expect(hotEst.isColdCache).toBe(false)
    expect(coldEst.isColdCache).toBe(true)
    expect(coldEst.singleTurnUsd).toBeGreaterThan(hotEst.singleTurnUsd)
    expect(coldEst.cheapAlternative?.modelId).toBe('deepseek-v4.1-flash')
    expect(coldEst.cheapAlternative!.singleTurnUsd).toBeLessThan(coldEst.singleTurnUsd)

    // 用客户自己令牌调用 deepseek-v4.1-flash 精估任务输出与轮数
    const mockRefineFetch: typeof fetch = async () =>
      new Response(
        [
          'data: {"choices":[{"index":0,"delta":{"content":"{\\"estimatedOutputTokens\\":1600,\\"estimatedTurns\\":4,\\"reason\\":\\"多文件重构含单测\\"}"},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":180,"completion_tokens":32,"total_tokens":212}}\n\n',
          'data: [DONE]\n\n',
        ].join(''),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    const refined = await refineTurnCostWithCheapModel({
      targetModel: CLAUDE_MODEL,
      helperModel: FLASH_MODEL,
      helperToken: DUMMY_TOKEN,
      history: longHistory,
      draftText: '重构整个认证模块并补齐所有单测',
      catalog,
      allModels: [CODEX_MODEL, CLAUDE_MODEL, FLASH_MODEL],
      fetchImpl: mockRefineFetch,
    })
    expect(refined.estimator).toBe('cheap-model-refined')
    expect(refined.estimatorModelId).toBe('deepseek-v4.1-flash')
    expect(refined.estimatedOutputTokens).toBe(1600)
    expect(refined.estimatedTurns).toBe(4)
    expect(refined.estimatorCostUsd).toBeLessThan(0.001)
  })
})

function sseResponse(body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/event-stream', ...extraHeaders },
  })
}

function makeDeepSeekSse(content: string, opts?: { reasoning?: string; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> }): string {
  const chunks: string[] = []
  if (opts?.reasoning) {
    chunks.push(
      `data: ${JSON.stringify({
        id: 'chatcmpl_ds',
        object: 'chat.completion.chunk',
        model: 'deepseek-v4.1',
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: opts.reasoning }, finish_reason: null }],
      })}\n\n`,
    )
  }
  if (content) {
    chunks.push(
      `data: ${JSON.stringify({
        id: 'chatcmpl_ds',
        object: 'chat.completion.chunk',
        model: 'deepseek-v4.1',
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      })}\n\n`,
    )
  }
  if (opts?.toolCalls?.length) {
    opts.toolCalls.forEach((tc, idx) => {
      chunks.push(
        `data: ${JSON.stringify({
          id: 'chatcmpl_ds',
          object: 'chat.completion.chunk',
          model: 'deepseek-v4.1',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: idx,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      )
    })
  }
  chunks.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl_ds',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1',
      choices: [{ index: 0, delta: {}, finish_reason: opts?.toolCalls?.length ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_cache_hit_tokens: 80 },
    })}\n\n`,
  )
  chunks.push('data: [DONE]\n\n')
  return chunks.join('')
}

describe('路线 C：pi-ai 三厂商原生协议接入与同模型多令牌热切零损', () => {
  it.each([
    ['claude-sonnet-4-6', 'off', undefined, { type: 'disabled' }],
    ['claude-sonnet-4-6', 'high', 400, { type: 'disabled' }],
    ['claude-sonnet-4-6', 'off', 120, { type: 'disabled' }],
    ['claude-sonnet-4-6', 'high', undefined, { type: 'enabled', budget_tokens: 8192 }],
    ['other-messages-model', 'off', 400, undefined],
  ] as const)('%s 在 %s 和输出上限 %s 下显式遵守思考预算', async (id, thinkingLevel, maxOutputTokens, expected) => {
    let body: Record<string, unknown> = {}
    await streamModel({
      binding: { model: { ...CLAUDE_MODEL, id }, token: DUMMY_TOKEN, thinkingLevel },
      messages: [{ role: 'user', content: '你好', timestamp: 1 }],
      tools: [],
      maxOutputTokens,
      fetchImpl: async (_input, init) => {
        body = JSON.parse(String(init?.body))
        return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n')
      },
    })
    expect(body.model).toBe(id)
    expect(body.thinking).toEqual(expected)
    if (maxOutputTokens) expect(body.max_tokens).toBe(maxOutputTokens)
  })

  it('Codex / Claude / DeepSeek 走 pi-ai 原生适配器满足全部易拓网关协议约束', async () => {
    const captured: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const hdrs: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => {
        hdrs[k.toLowerCase()] = v
      })
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      captured.push({ url, headers: hdrs, body })

      if (url.includes('/v1/responses')) {
        const sse = [
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } })}\n\n`,
          `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: '分析中' })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: '分析中' }], encrypted_content: 'enc_codex_sig' } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1', content: [] } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 1, delta: 'Codex 回复' })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'Codex 回复' }] } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 } } } })}\n\n`,
        ].join('')
        return sseResponse(sse)
      }

      if (url.includes('/v1/messages')) {
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_c1', model: 'claude-sonnet-4-6', role: 'assistant', usage: { input_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 40, output_tokens: 1 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Claude 思考' } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_claude_123' } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Claude 回复' } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 40, output_tokens: 25 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        ].join('')
        return sseResponse(sse)
      }

      return sseResponse(makeDeepSeekSse('DeepSeek 回复', { reasoning: 'DS 思考' }))
    }

    const baseMessages: CanonicalMessage[] = [
      { role: 'system', content: '系统约束：严谨核实代码。', timestamp: 1 },
      { role: 'user', content: '你好', timestamp: 2 },
    ]

    // 1. Codex
    const codexOut = await streamModel({
      binding: { model: CODEX_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'high' },
      messages: baseMessages,
      tools: [],
      fetchImpl: mockFetch,
    })
    expect(codexOut.message.stopReason).toBe('stop')
    expect(codexOut.message.usage).toMatchObject({
      inputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20, totalTokens: 120,
    })
    expect(captured[0]!.url).toBe('https://www.yituohub.si/v1/responses')
    expect(captured[0]!.body.store).toBe(false)
    expect(captured[0]!.body.max_output_tokens).toBeUndefined()
    expect(String(captured[0]!.body.instructions)).toContain('系统约束：严谨核实代码。')
    expect((captured[0]!.body.input as Array<{ role?: string }>).some((i) => i.role === 'developer' || i.role === 'system')).toBe(false)

    // 2. Claude（确保剥离末尾 /v1，不出现 /v1/v1/messages，保留双鉴权头与 cache_control，透传缓存读写）
    const claudeOut = await streamModel({
      binding: { model: CLAUDE_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'medium' },
      messages: baseMessages,
      tools: [],
      fetchImpl: mockFetch,
    })
    expect(claudeOut.message.stopReason).toBe('stop')
    expect(claudeOut.message.usage).toMatchObject({
      inputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 40, outputTokens: 25, totalTokens: 315,
    })
    expect(captured[1]!.url).toContain('https://www.yituohub.si/v1/messages')
    expect(captured[1]!.url).not.toContain('/v1/v1/')
    expect(captured[1]!.headers['authorization']).toBe(`Bearer ${DUMMY_TOKEN.apiKey}`)
    expect(captured[1]!.headers['x-api-key']).toBe(DUMMY_TOKEN.apiKey)
    expect(JSON.stringify(captured[1]!.body)).toContain('"cache_control"')

    // 3. DeepSeek（含异构历史 assistant 自动补齐 reasoning_content、不发 store/developer）
    const dsHistory: CanonicalMessage[] = [
      ...baseMessages,
      {
        role: 'assistant',
        vendor: 'claude',
        protocol: 'anthropic-messages',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'toolCall', id: 'toolu_prev_1', name: 'read', arguments: { path: 'a.ts' } }],
        usage: emptyUsage(),
        stopReason: 'toolUse',
        timestamp: 3,
      },
      {
        role: 'toolResult',
        toolCallId: 'toolu_prev_1',
        toolName: 'read',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: 4,
      },
    ]
    const dsOut = await streamModel({
      binding: { model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'high' },
      messages: dsHistory,
      tools: [],
      fetchImpl: mockFetch,
    })
    expect(dsOut.message.stopReason).toBe('stop')
    expect(dsOut.message.usage).toMatchObject({
      inputTokens: 40, cacheReadTokens: 80, cacheWriteTokens: 0, outputTokens: 30, totalTokens: 150,
    })
    expect(captured[2]!.url).toBe('https://www.yituohub.si/v1/chat/completions')
    expect(captured[2]!.body.thinking).toEqual({ type: 'enabled' })
    expect(captured[2]!.body.store).toBeUndefined()
    const dsWireMsgs = captured[2]!.body.messages as Array<Record<string, unknown>>
    expect(dsWireMsgs[0]?.role).toBe('system')
    const dsAssistant = dsWireMsgs.find((m) => m.role === 'assistant')
    expect(typeof dsAssistant?.reasoning_content).toBe('string')
  })

  it('同模型多令牌热切时使用逻辑 vendor 作为 provider，零损保留 thinking 签名与 toolCallId', async () => {
    const extToken: TokenPoolEntry = {
      id: 'ext-token-2',
      label: '扩展专组令牌',
      group: 'vip',
      source: 'manual',
      apiKey: 'sk-ext-token-0002',
      baseUrl: 'https://www.yituohub.si/v1',
    }
    const claudeOnExtToken: ModelDescriptor = {
      ...CLAUDE_MODEL,
      tokenId: extToken.id,
      tokenLabel: extToken.label,
      tokenGroup: extToken.group,
    }
    const codexOnExtToken: ModelDescriptor = {
      ...CODEX_MODEL,
      tokenId: extToken.id,
      tokenLabel: extToken.label,
      tokenGroup: extToken.group,
    }

    // Claude 同模型换令牌：必须原样保留 thinking signature 与 tool_use.id
    const claudeHistory: CanonicalMessage[] = [
      { role: 'system', content: 'sys', timestamp: 1 },
      { role: 'user', content: '检查代码', timestamp: 2 },
      {
        role: 'assistant',
        vendor: 'claude',
        protocol: 'anthropic-messages',
        model: 'claude-sonnet-4-6',
        tokenId: 'primary',
        tokenLabel: '默认令牌',
        content: [
          { type: 'thinking', thinking: '原始思维链', thinkingSignature: 'sig_claude_keep_me' },
          { type: 'toolCall', id: 'toolu_same_token_switch_1', name: 'read', arguments: { path: 'x.ts' } },
        ],
        usage: emptyUsage(),
        stopReason: 'toolUse',
        timestamp: 3,
      },
      {
        role: 'toolResult',
        toolCallId: 'toolu_same_token_switch_1',
        toolName: 'read',
        content: [{ type: 'text', text: 'export const ok = true' }],
        isError: false,
        timestamp: 4,
      },
    ]

    let sentClaudeBody: Record<string, unknown> = {}
    await streamModel({
      binding: { model: claudeOnExtToken, token: extToken, thinkingLevel: 'high' },
      messages: claudeHistory,
      tools: [],
      fetchImpl: async (_input, init) => {
        sentClaudeBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse(
          [
            `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm2', model: 'claude-sonnet-4-6', role: 'assistant', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ].join(''),
        )
      },
    })

    const sentClaudeMsgs = sentClaudeBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    const assistantBlocks = sentClaudeMsgs.find((m) => m.role === 'assistant')!.content
    expect(assistantBlocks.some((b) => b.type === 'thinking' && b.signature === 'sig_claude_keep_me')).toBe(true)
    expect(assistantBlocks.some((b) => b.type === 'tool_use' && b.id === 'toolu_same_token_switch_1')).toBe(true)

    // Codex 同模型换令牌：必须原样保留 reasoning encrypted_content 与 function_call id/call_id
    const codexHistory: CanonicalMessage[] = [
      { role: 'system', content: 'sys', timestamp: 1 },
      { role: 'user', content: '继续', timestamp: 2 },
      {
        role: 'assistant',
        vendor: 'codex',
        protocol: 'openai-responses',
        model: 'gpt-5.4',
        tokenId: 'primary',
        tokenLabel: '默认令牌',
        content: [
          {
            type: 'thinking',
            thinking: '原推理',
            thinkingSignature: JSON.stringify({
              type: 'reasoning',
              id: 'rs_keep_99',
              summary: [{ type: 'summary_text', text: '原推理' }],
              encrypted_content: 'enc_keep_99',
            }),
          },
          { type: 'toolCall', id: 'call_keep_99|fc_keep_99', name: 'read', arguments: { path: 'x.ts' } },
        ],
        usage: emptyUsage(),
        stopReason: 'toolUse',
        timestamp: 3,
      },
      {
        role: 'toolResult',
        toolCallId: 'call_keep_99|fc_keep_99',
        toolName: 'read',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: 4,
      },
    ]

    let sentCodexBody: Record<string, unknown> = {}
    await streamModel({
      binding: { model: codexOnExtToken, token: extToken, thinkingLevel: 'high' },
      messages: codexHistory,
      tools: [],
      fetchImpl: async (_input, init) => {
        sentCodexBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse(
          [
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_2', content: [] } })}\n\n`,
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'done' })}\n\n`,
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_2', content: [{ type: 'output_text', text: 'done' }] } })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_2', status: 'completed', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })}\n\n`,
          ].join(''),
        )
      },
    })

    const codexInput = sentCodexBody.input as Array<Record<string, unknown>>
    expect(codexInput.some((item) => item.type === 'reasoning' && item.encrypted_content === 'enc_keep_99')).toBe(true)
    expect(codexInput.some((item) => item.type === 'function_call' && item.call_id === 'call_keep_99' && item.id === 'fc_keep_99')).toBe(true)
  })

  it('vendor=other 国模（glm-5.3）走标准 /v1/chat/completions 不发 DeepSeek thinking，且支持跨厂商清洗与系统提示自知当前模型', async () => {
    const glmModel = inferModelDescriptor(
      { id: 'glm-5.3', owned_by: 'openai', supported_endpoint_types: ['openai', 'openai-response'] },
      DUMMY_TOKEN,
    )!
    expect(glmModel.vendor).toBe('other')
    expect(glmModel.protocol).toBe('openai-chat')

    // 1. transformMessages 中 vendor='other' 作为合法逻辑 provider 正常参与跨厂商清洗与同模型多令牌热切
    const history: CanonicalMessage[] = [
      { role: 'system', content: 'sys', timestamp: 1 },
      { role: 'user', content: '测试', timestamp: 2 },
      {
        role: 'assistant',
        vendor: 'claude',
        protocol: 'anthropic-messages',
        model: 'claude-sonnet-4-6',
        content: [
          { type: 'thinking', thinking: 'claude thought', thinkingSignature: 'sig_c' },
          { type: 'text', text: 'claude reply' },
        ],
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: 3,
      },
      { role: 'user', content: '切到 glm-5.3', timestamp: 4 },
      {
        role: 'assistant',
        vendor: 'other',
        protocol: 'openai-chat',
        model: 'glm-5.3',
        tokenId: 'primary',
        content: [
          { type: 'thinking', thinking: 'glm thought', thinkingSignature: 'reasoning_content' },
          { type: 'text', text: 'glm reply' },
        ],
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: 5,
      },
    ]
    const projected = transformMessages(history, { targetModel: glmModel, targetProtocol: 'openai-chat' })
    expect(validateCanonicalProtocolInvariants(projected, 'openai-chat')).toEqual([])
    const assistants = projected.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect(assistants[0]!.content.some((b) => b.type === 'thinking')).toBe(false)
    expect(assistants[1]!.vendor).toBe('other')
    expect(assistants[1]!.content.some((b) => b.type === 'thinking')).toBe(true)

    // 2. streamModel 对 vendor='other' 走标准 /v1/chat/completions，绝不注入 DeepSeek 专属 thinking:{type}
    let capturedUrl = ''
    let capturedBody: Record<string, unknown> = {}
    const out = await streamModel({
      binding: { model: glmModel, token: DUMMY_TOKEN, thinkingLevel: 'high' },
      messages: [
        { role: 'system', content: '你是助手', timestamp: 1 },
        { role: 'user', content: '你好', timestamp: 2 },
      ],
      tools: [],
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse(makeDeepSeekSse('GLM 回复'))
      },
    })
    expect(out.message.stopReason).toBe('stop')
    expect(out.message.vendor).toBe('other')
    expect(capturedUrl).toBe('https://www.yituohub.si/v1/chat/completions')
    expect(capturedBody.thinking).toBeUndefined()

    // 3. AgentEngine 在 systemSections 中准确告知当前运行模型，并在切模型后同步更新
    const dir = mkdtempSync(join(tmpdir(), 'yituo-model-id-sys-'))
    try {
      const store = SessionStore.create(join(dir, 's.jsonl'), dir)
      const sentSystems: string[] = []
      const engine = new AgentEngine({
        session: store,
        binding: { model: glmModel, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> }
          const sys = body.messages?.find((m) => m.role === 'system')?.content ?? ''
          sentSystems.push(sys)
          return sseResponse(makeDeepSeekSse('好的'))
        },
      })

      await engine.prompt('你是哪个模型？')
      expect(sentSystems[0]).toContain('当前运行模型：glm-5.3')

      await engine.switchModel({ model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' })
      await engine.prompt('现在呢？')
      expect(sentSystems[1]).toContain('当前运行模型：deepseek-v4.1')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('生产短板补齐：compaction 完整喂参、Agent 重试/溢出自愈/排队、4 工具健壮性', () => {
  it('compactSessionClientPi 喂给摘要模型的是完整原始对话与工具输出而非截短降级摘要', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-compact-full-'))
    try {
      const store = SessionStore.create(join(dir, 's.jsonl'), dir, { title: '完整喂参验证' })
      // 刻意在超过旧截断阈值（180/200/100 字符）的位置埋入关键标记
      const userTailMarker = 'USER_CRITICAL_CONSTRAINT_AT_CHAR_320'
      const assistantTailMarker = 'ASSISTANT_ROOT_CAUSE_AT_CHAR_360'
      const toolTailMarker = 'TOOL_ERROR_STACK_AT_CHAR_280'
      store.appendMessage({
        role: 'user',
        content: `${'用户需求铺垫说明。'.repeat(30)}${userTailMarker}`,
        timestamp: 1,
      })
      store.appendMessage({
        role: 'assistant',
        vendor: 'deepseek',
        protocol: 'deepseek-chat',
        model: 'deepseek-v4.1',
        content: [
          { type: 'text', text: `${'详细代码分析与推演过程。'.repeat(30)}${assistantTailMarker}` },
          { type: 'toolCall', id: 'tc_full_1', name: 'read', arguments: { path: 'src/deep-core.ts' } },
        ],
        usage: emptyUsage(),
        stopReason: 'toolUse',
        timestamp: 2,
      })
      store.appendMessage({
        role: 'toolResult',
        toolCallId: 'tc_full_1',
        toolName: 'read',
        content: [{ type: 'text', text: `${'const filler = 1234567890;\n'.repeat(12)}${toolTailMarker}` }],
        isError: false,
        details: { path: 'src/deep-core.ts' },
        timestamp: 3,
      })
      store.appendMessage({
        role: 'user',
        content: '最新一轮继续：请基于上面的核查结果给出下一步修改方案并确认所有单测通过。',
        timestamp: 4,
      })
      store.appendMessage({
        role: 'assistant',
        vendor: 'deepseek',
        protocol: 'deepseek-chat',
        model: 'deepseek-v4.1',
        content: [{ type: 'text', text: '好的，接下来开始按拍板方案推进修改并运行完整测试。' }],
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: 5,
      })

      let capturedSummarizerPrompt = ''
      const summarizerBinding: ActiveModelBinding = {
        model: { ...DEEPSEEK_MODEL, id: 'deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash' },
        token: DUMMY_TOKEN,
        thinkingLevel: 'off',
      }

      const entry = await compactSessionClientPi({
        session: store,
        keepRecentTokens: 20,
        summarizerBinding,
        fetchImpl: async (_input, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ content: string }> }
          capturedSummarizerPrompt = parsed.messages.map((m) => m.content).join('\n')
          return sseResponse(makeDeepSeekSse('## 目标\n完整保留\n## 已拍板决策\n已确认\n## 已改动与已读文件\nsrc/deep-core.ts\n## 当前进度与未解问题\n无'))
        },
      })

      expect(entry).not.toBeNull()
      expect(capturedSummarizerPrompt).toContain(userTailMarker)
      expect(capturedSummarizerPrompt).toContain(assistantTailMarker)
      expect(capturedSummarizerPrompt).toContain(toolTailMarker)
      expect(capturedSummarizerPrompt).toContain('src/deep-core.ts')
      expect(entry!.summary).toContain('## 目标')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('AgentEngine 429/529 尊重 Retry-After 自动退避重试，且支持 Abort 立即打断等待', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-retry-'))
    try {
      const store = SessionStore.create(join(dir, 's.jsonl'), dir)
      const sleepCalls: number[] = []
      let attempts = 0

      const engine = new AgentEngine({
        session: store,
        binding: { model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        maxStreamRetries: 2,
        retryBaseDelayMs: 15,
        sleepImpl: async (ms) => {
          sleepCalls.push(ms)
          return true
        },
        fetchImpl: async () => {
          attempts++
          if (attempts === 1) {
            return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
              status: 429,
              headers: { 'Content-Type': 'application/json', 'Retry-After': '2' },
            })
          }
          if (attempts === 2) {
            return new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
              status: 529,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          return sseResponse(makeDeepSeekSse('重试成功'))
        },
      })

      const res = await engine.prompt('测试重试')
      expect(res.stopReason).toBe('stop')
      expect(attempts).toBe(3)
      // 第 1 次遵循 Retry-After: 2 -> 2000ms；第 2 次走指数退避 15 * 2^1 = 30ms
      expect(sleepCalls).toEqual([2000, 30])

      // 验证 Abort 立即打断 30 秒退避等待
      const storeAbort = SessionStore.create(join(dir, 's-abort.jsonl'), dir)
      const abortEngine = new AgentEngine({
        session: storeAbort,
        binding: { model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        maxStreamRetries: 2,
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
          }),
      })

      const t0 = performance.now()
      const runPromise = abortEngine.prompt('触发退避后立即中止')
      setTimeout(() => abortEngine.abort(), 30)
      const abortRes = await runPromise
      expect(abortRes.stopReason).toBe('aborted')
      expect(performance.now() - t0).toBeLessThan(1000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('AgentEngine 遇 context_length_exceeded 自动触发 1 次压缩自愈并续跑，持续超限时防死循环', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-overflow-'))
    try {
      // 场景 1：首次超限 -> 自动压缩 -> 第 2 次成功
      const store = SessionStore.create(join(dir, 's1.jsonl'), dir)
      store.appendMessage({ role: 'user', content: '历史轮次 1：修复认证模块', timestamp: 1 })
      store.appendMessage({
        role: 'assistant',
        vendor: 'deepseek',
        protocol: 'deepseek-chat',
        model: 'deepseek-v4.1',
        content: [{ type: 'text', text: '决定：保持 safeStorage 加密存储。' }],
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: 2,
      })
      store.appendMessage({ role: 'user', content: '历史轮次 2：检查路由', timestamp: 3 })
      store.appendMessage({
        role: 'assistant',
        vendor: 'deepseek',
        protocol: 'deepseek-chat',
        model: 'deepseek-v4.1',
        content: [{ type: 'text', text: '路由检查完毕。' }],
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: 4,
      })

      const events: AgentEvent[] = []
      let calls = 0
      let secondPayloadText = ''
      const engine = new AgentEngine({
        session: store,
        binding: { model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        fetchImpl: async (_input, init) => {
          calls++
          if (calls === 1) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 'context_length_exceeded',
                  message: "This model's maximum context length is 128000 tokens. Your request exceeded context_length_exceeded.",
                },
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            )
          }
          secondPayloadText = String(init?.body ?? '')
          return sseResponse(makeDeepSeekSse('压缩后自愈成功'))
        },
      })
      engine.subscribe((e) => events.push(e))

      const res = await engine.prompt('继续推进')
      expect(res.stopReason).toBe('stop')
      expect(calls).toBe(2)
      expect(events.filter((e) => e.type === 'compaction_completed')).toHaveLength(1)
      expect(secondPayloadText).toContain('[Earlier conversation summary]')

      // 场景 2：持续返回 context_length_exceeded 时仅压缩 1 次后立刻终止，绝不死循环
      const storeLoop = SessionStore.create(join(dir, 's2.jsonl'), dir)
      storeLoop.appendMessage({ role: 'user', content: '一', timestamp: 1 })
      storeLoop.appendMessage({
        role: 'assistant',
        vendor: 'deepseek',
        protocol: 'deepseek-chat',
        model: 'deepseek-v4.1',
        content: [{ type: 'text', text: '二' }],
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: 2,
      })
      storeLoop.appendMessage({ role: 'user', content: '三', timestamp: 3 })

      let loopCalls = 0
      const loopEvents: AgentEvent[] = []
      const loopEngine = new AgentEngine({
        session: storeLoop,
        binding: { model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        fetchImpl: async () => {
          loopCalls++
          return new Response(
            JSON.stringify({ error: { message: 'prompt is too long: 300000 tokens > 200000 maximum' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          )
        },
      })
      loopEngine.subscribe((e) => loopEvents.push(e))

      const loopRes = await loopEngine.prompt('触发防死循环')
      expect(loopRes.stopReason).toBe('error')
      expect(loopCalls).toBe(2)
      expect(loopEvents.filter((e) => e.type === 'compaction_completed')).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('AgentEngine 支持运行中 queueFollowUp 与 steer 排队且不破坏 prompt 并发保护', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-queue-'))
    try {
      writeFileSync(join(dir, 'a.txt'), 'file-a', 'utf8')
      writeFileSync(join(dir, 'b.txt'), 'file-b', 'utf8')

      // 1. queueFollowUp：运行中排队追问，首个任务收敛后自动衔接执行
      const store1 = SessionStore.create(join(dir, 'q1.jsonl'), dir)
      let turn = 0
      let concurrentPromptRejected = false
      const seenUserBodies: string[] = []
      const engine1 = new AgentEngine({
        session: store1,
        binding: { model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        fetchImpl: async (_input, init) => {
          turn++
          seenUserBodies.push(String(init?.body ?? ''))
          if (turn === 1) {
            // 仍在运行中，验证 prompt() 并发保护依旧生效，同时 queueFollowUp 排队成功
            try {
              await engine1.prompt('非法并发调用')
            } catch {
              concurrentPromptRejected = true
            }
            engine1.queueFollowUp('紧接着请执行第二条追问')
            return sseResponse(makeDeepSeekSse('第一轮完成'))
          }
          return sseResponse(makeDeepSeekSse('第二轮追问完成'))
        },
      })

      const res1 = await engine1.prompt('第一条指令')
      expect(res1.stopReason).toBe('stop')
      expect(concurrentPromptRejected).toBe(true)
      expect(turn).toBe(2)
      expect(seenUserBodies[1]).toContain('紧接着请执行第二条追问')

      // 2. steer：在工具批次中途插队，跳过剩余未执行工具并立即将 steer 交给下一轮模型
      const store2 = SessionStore.create(join(dir, 'q2.jsonl'), dir)
      let steerTurn = 0
      const executedToolPaths: string[] = []
      const customTools = createCoreTools().map((t) =>
        t.name === 'read'
          ? {
              ...t,
              async execute(id: string, args: Record<string, unknown>, ctx: Parameters<typeof t.execute>[2]) {
                executedToolPaths.push(String(args.path))
                if (args.path === 'a.txt') {
                  engine2.steer('先别读 b.txt，直接按 a.txt 总结')
                }
                return t.execute(id, args, ctx)
              },
            }
          : t,
      )
      let steerTurn2Body = ''
      const engine2 = new AgentEngine({
        session: store2,
        binding: { model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        tools: customTools,
        fetchImpl: async (_input, init) => {
          steerTurn++
          if (steerTurn === 1) {
            return sseResponse(
              makeDeepSeekSse('读取两个文件', {
                toolCalls: [
                  { id: 'tc_a', name: 'read', args: { path: 'a.txt' } },
                  { id: 'tc_b', name: 'read', args: { path: 'b.txt' } },
                ],
              }),
            )
          }
          steerTurn2Body = String(init?.body ?? '')
          return sseResponse(makeDeepSeekSse('收到插队指令，已完成总结'))
        },
      })

      const res2 = await engine2.prompt('请读取 a.txt 和 b.txt')
      expect(res2.stopReason).toBe('stop')
      expect(executedToolPaths).toEqual(['a.txt'])
      expect(steerTurn).toBe(2)
      expect(steerTurn2Body).toContain('先别读 b.txt，直接按 a.txt 总结')
      // 验证会话仍满足严格 toolCall/toolResult 配对不变量
      expect(validateCanonicalProtocolInvariants(store2.buildProjectedMessages().messages, 'deepseek-chat')).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tools.ts 增强：read 图片/二进制保护、edit BOM+CRLF/模糊匹配/JSON字符串参数/并发写锁、bash 跨平台解析', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-tools-hardened-'))
    const artifacts = join(dir, '.artifacts')
    try {
      const tools = createCoreTools()
      const byName = new Map(tools.map((t) => [t.name, t]))

      // 1. read PNG 图片返回图片块 + 说明
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
      writeFileSync(join(dir, 'logo.png'), pngBytes)
      const imgRes = await byName.get('read')!.execute('t_img', { path: 'logo.png' }, { cwd: dir, artifactDir: artifacts })
      expect(imgRes.isError).toBeFalsy()
      expect(imgRes.details?.isImage).toBe(true)
      expect(imgRes.details?.mimeType).toBe('image/png')
      expect(imgRes.content.some((b) => b.type === 'image' && b.mimeType === 'image/png' && b.data === pngBytes.toString('base64'))).toBe(true)

      // 2. read 二进制文件返回清晰提示而非乱码
      const binBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0xff, 0xfe])
      writeFileSync(join(dir, 'native.bin'), binBytes)
      const binRes = await byName.get('read')!.execute('t_bin', { path: 'native.bin' }, { cwd: dir, artifactDir: artifacts })
      expect(binRes.isError).toBeFalsy()
      expect(binRes.details?.isBinary).toBe(true)
      expect(binRes.content[0]!.type === 'text' && binRes.content[0]!.text).toContain('二进制文件')

      // 3. edit 保留 UTF-8 BOM 与 CRLF 行尾
      const bomCrlfPath = join(dir, 'win.ts')
      writeFileSync(bomCrlfPath, '\uFEFFconst a = 1;\r\nconst b = 2;\r\n', 'utf8')
      const bomRes = await byName.get('edit')!.execute(
        't_bom',
        { path: 'win.ts', oldText: 'const a = 1;\nconst b = 2;', newText: 'const a = 10;\nconst b = 20;' },
        { cwd: dir, artifactDir: artifacts },
      )
      expect(bomRes.isError).toBeFalsy()
      const diskBom = readFileSync(bomCrlfPath, 'utf8')
      expect(diskBom.startsWith('\uFEFF')).toBe(true)
      expect(diskBom).toBe('\uFEFFconst a = 10;\r\nconst b = 20;\r\n')
      expect(bomRes.details?.preservedBom).toBe(true)
      expect(bomRes.details?.preservedLineEnding).toBe('CRLF')

      // 4. edit 智能引号与尾随空白模糊回退匹配
      const fuzzyPath = join(dir, 'fuzzy.ts')
      writeFileSync(fuzzyPath, 'const title = \u201Chello\u201D;   \nconst keep = \u2018untouched\u2019;\n', 'utf8')
      const fuzzyRes = await byName.get('edit')!.execute(
        't_fuzzy',
        { path: 'fuzzy.ts', oldText: 'const title = "hello";', newText: 'const title = "world";' },
        { cwd: dir, artifactDir: artifacts },
      )
      expect(fuzzyRes.isError).toBeFalsy()
      expect(fuzzyRes.details?.fuzzyMatched).toBe(true)
      expect(readFileSync(fuzzyPath, 'utf8')).toBe('const title = "world";\nconst keep = \u2018untouched\u2019;\n')

      // 5. edit 容错模型把 edits 错发为 JSON 字符串
      const jsonEditsPath = join(dir, 'json-edits.ts')
      writeFileSync(jsonEditsPath, 'const x = 1\nconst y = 2\n', 'utf8')
      const jsonEditsRes = await byName.get('edit')!.execute(
        't_json',
        {
          path: 'json-edits.ts',
          edits: JSON.stringify([
            { oldText: 'const x = 1', newText: 'const x = 100' },
            { oldText: 'const y = 2', newText: 'const y = 200' },
          ]),
        },
        { cwd: dir, artifactDir: artifacts },
      )
      expect(jsonEditsRes.isError).toBeFalsy()
      expect(readFileSync(jsonEditsPath, 'utf8')).toBe('const x = 100\nconst y = 200\n')

      // 6. edit 同路径异步写锁：并发编辑同一文件两处不互相覆盖
      const lockPath = join(dir, 'concurrent.ts')
      writeFileSync(lockPath, 'export const first = 1\nexport const second = 2\n', 'utf8')
      const [e1, e2] = await Promise.all([
        byName.get('edit')!.execute('t_l1', { path: 'concurrent.ts', oldText: 'first = 1', newText: 'first = 11' }, { cwd: dir, artifactDir: artifacts }),
        byName.get('edit')!.execute('t_l2', { path: 'concurrent.ts', oldText: 'second = 2', newText: 'second = 22' }, { cwd: dir, artifactDir: artifacts }),
      ])
      expect(e1.isError).toBeFalsy()
      expect(e2.isError).toBeFalsy()
      expect(readFileSync(lockPath, 'utf8')).toBe('export const first = 11\nexport const second = 22\n')

      // 7. bash 跨平台 Shell 解析验证
      const winPs = resolveBashSpawnSpec('echo hi', 'win32', {})
      expect(winPs.shell).toBe('powershell.exe')
      expect(winPs.detached).toBe(false)
      const winCmd = resolveBashSpawnSpec('echo hi', 'win32', { YITUO_WIN_SHELL: 'cmd', COMSPEC: 'cmd.exe' })
      expect(winCmd.shell).toBe('cmd.exe')
      const macSpec = resolveBashSpawnSpec('echo hi', 'darwin', {})
      expect(macSpec.shell).toBe('/bin/zsh')
      expect(macSpec.detached).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('附件内核模型、JSONL 轻量落盘、跨三厂商视觉/文本装配与成本预估联动', () => {
  function createLargePngBuffer(minBytes = 220 * 1024): Buffer {
    const header = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
      0xde,
    ])
    const payloadLen = Math.max(0, minBytes - header.length)
    const body = Buffer.alloc(payloadLen, 0x5a)
    return Buffer.concat([header, body])
  }

  it('200KB+ PNG 附件：JSONL 增量 < 4KB 且不含 base64，Codex/Claude 收到真实 ImageBlock 返回 200，切 DeepSeek 安全降级返回 200', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-att-vision-'))
    try {
      const pngPath = join(dir, 'screenshot.png')
      const pngBuf = createLargePngBuffer(220 * 1024)
      writeFileSync(pngPath, pngBuf)
      const expectedBase64 = pngBuf.toString('base64')

      const imgAtt: AttachmentRef = {
        id: 'att_img_1',
        kind: 'image',
        name: 'screenshot.png',
        mimeType: 'image/png',
        sizeBytes: pngBuf.length,
        diskPath: pngPath,
        previewUrl: 'yituo-att://asset/t1/screenshot.png',
        width: 1280,
        height: 720,
        estimatedTokens: 1315,
      }

      // 1. 验证 SessionStore.appendMessage 主动剥离带 attachments 的用户消息中的 ImageBlock base64
      const directFile = join(dir, 'direct.jsonl')
      const directStore = SessionStore.create(directFile, dir, { title: '直写剥离验证' })
      const sizeBeforeDirect = statSync(directFile).size
      directStore.appendMessage({
        role: 'user',
        content: [
          { type: 'text', text: '看看这张原图' },
          { type: 'image', mimeType: 'image/png', data: expectedBase64 },
        ],
        attachments: [imgAtt],
        timestamp: 1,
      })
      const directDelta = statSync(directFile).size - sizeBeforeDirect
      expect(directDelta).toBeLessThan(4096)
      const rawDirectJsonl = readFileSync(directFile, 'utf8')
      expect(rawDirectJsonl).not.toContain(expectedBase64.slice(0, 128))
      const reopenedDirect = SessionStore.open(directFile)
      const firstDirectMsg = reopenedDirect.buildProjectedMessages().messages[0]
      expect(firstDirectMsg?.role).toBe('user')
      if (firstDirectMsg?.role === 'user') {
        expect(firstDirectMsg.attachments).toHaveLength(1)
        expect(firstDirectMsg.attachments?.[0]?.diskPath).toBe(pngPath)
      }

      // 2. 验证 AgentEngine 完整跨三厂商接力：Codex(纯图无文字) -> Claude -> DeepSeek
      const sessionFile = join(dir, 'session.jsonl')
      const store = SessionStore.create(sessionFile, dir, { title: '跨三厂商图集' })
      const captured: Array<{ url: string; body: Record<string, unknown> }> = []

      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        captured.push({ url, body })

        if (url.includes('/v1/responses')) {
          return sseResponse(
            [
              `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_v1', content: [] } })}\n\n`,
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'Codex 已看图' })}\n\n`,
              `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_v1', content: [{ type: 'output_text', text: 'Codex 已看图' }] } })}\n\n`,
              `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_v1', status: 'completed', usage: { input_tokens: 1400, output_tokens: 15, total_tokens: 1415 } } })}\n\n`,
            ].join(''),
          )
        }

        if (url.includes('/v1/messages')) {
          return sseResponse(
            [
              `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_c_v1', model: 'claude-sonnet-4-6', role: 'assistant', usage: { input_tokens: 1450, output_tokens: 1 } } })}\n\n`,
              `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude 已接力看图' } })}\n\n`,
              `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
              `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 18 } })}\n\n`,
              `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
            ].join(''),
          )
        }

        // DeepSeek 严格拒绝任何 image_url 或非字符串用户消息，模拟真实网关 400 拦截
        const msgs = (body.messages as Array<Record<string, unknown>>) ?? []
        for (const m of msgs) {
          if (m.role === 'user' && Array.isArray(m.content)) {
            return new Response(JSON.stringify({ error: { message: 'DeepSeek does not support multimodal content array' } }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            })
          }
        }
        return sseResponse(makeDeepSeekSse('DeepSeek 已结合上下文继续'))
      }

      const engine = new AgentEngine({
        session: store,
        binding: { model: CODEX_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        fetchImpl: mockFetch,
      })

      const sizeBeforePrompt = statSync(sessionFile).size
      // 仅发送图片附件、文本为空，也必须正常发起对话
      const r1 = await engine.prompt('   ', [imgAtt])
      expect(r1.stopReason).toBe('stop')
      expect(r1.metrics[0]?.httpStatus).toBe(200)

      const jsonlDeltaAfterPrompt = statSync(sessionFile).size - sizeBeforePrompt
      expect(jsonlDeltaAfterPrompt).toBeLessThan(4096)
      expect(readFileSync(sessionFile, 'utf8')).not.toContain(expectedBase64.slice(0, 128))

      // Codex 收到真实 input_image base64
      const codexInput = captured[0]!.body.input as Array<{ role?: string; content?: Array<Record<string, unknown>> }>
      const codexUser = codexInput.find((i) => i.role === 'user')
      expect(codexUser?.content?.some((c) => c.type === 'input_image' && c.image_url === `data:image/png;base64,${expectedBase64}`)).toBe(true)

      // 切换 Claude 继续对话，历史图片自动按需读盘装配为 Anthropic image block
      await engine.switchModel({ model: CLAUDE_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' })
      const r2 = await engine.prompt('请结合截图细节补充说明')
      expect(r2.stopReason).toBe('stop')
      expect(r2.metrics[0]?.httpStatus).toBe(200)
      const claudeMsgs = captured[1]!.body.messages as Array<{ role: string; content: unknown }>
      const claudeFirstUser = claudeMsgs.find((m) => m.role === 'user')
      expect(Array.isArray(claudeFirstUser?.content)).toBe(true)
      const claudeBlocks = claudeFirstUser?.content as Array<Record<string, unknown>>
      expect(
        claudeBlocks.some(
          (b) =>
            b.type === 'image' &&
            typeof b.source === 'object' &&
            b.source !== null &&
            (b.source as Record<string, unknown>).data === expectedBase64,
        ),
      ).toBe(true)

      // 切换 DeepSeek（supportsVision: false），必须安全降级为中文占位文本且返回 HTTP 200（零 400）
      await engine.switchModel({ model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' })
      const r3 = await engine.prompt('现在请给出具体修改方案')
      expect(r3.stopReason).toBe('stop')
      expect(r3.metrics[0]?.httpStatus).toBe(200)
      const dsBodyStr = JSON.stringify(captured[2]!.body)
      expect(dsBodyStr).not.toContain('image_url')
      expect(dsBodyStr).not.toContain(expectedBase64.slice(0, 64))
      expect(dsBodyStr).toContain('[图片附件：screenshot.png（当前模型不支持视觉，请结合已有上下文继续）]')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('文本与 PDF 附件：小文件完整内联，大文件仅附预览并标注路径指引 read 工具读取', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yituo-att-docs-'))
    try {
      const smallTsPath = join(dir, 'small.ts')
      writeFileSync(smallTsPath, 'export const magicNumber = 42\n', 'utf8')

      const bigLogPath = join(dir, 'server.log')
      const bigLogContent = Array.from({ length: 400 }, (_, i) => `[INFO] line ${i + 1} payload=${'x'.repeat(50)}`).join('\n')
      writeFileSync(bigLogPath, bigLogContent, 'utf8')

      const smallPdfExtracted = join(dir, 'brief.extracted.txt')
      writeFileSync(smallPdfExtracted, '易拓设计简报：核心目标是跨模型零损切换。', 'utf8')

      const largePdfExtracted = join(dir, 'manual.extracted.txt')
      writeFileSync(largePdfExtracted, '章节内容\n'.repeat(2500), 'utf8')

      const smallTextAtt: AttachmentRef = {
        id: 'att_txt_small',
        kind: 'text',
        name: 'small.ts',
        mimeType: 'text/typescript',
        sizeBytes: 30,
        diskPath: smallTsPath,
        inlineText: 'export const magicNumber = 42\n',
        lineCount: 1,
        estimatedTokens: 12,
      }

      const largeTextAtt: AttachmentRef = {
        id: 'att_txt_big',
        kind: 'text',
        name: 'server.log',
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(bigLogContent, 'utf8'),
        diskPath: bigLogPath,
        inlineText: bigLogContent.slice(0, 200),
        lineCount: 400,
        estimatedTokens: 120,
      }

      const smallPdfAtt: AttachmentRef = {
        id: 'att_pdf_small',
        kind: 'pdf',
        name: 'brief.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 36_000,
        diskPath: join(dir, 'brief.pdf'),
        extractedPath: smallPdfExtracted,
        inlineText: '易拓设计简报：核心目标是跨模型零损切换。',
        pageCount: 2,
        estimatedTokens: 40,
      }

      const largePdfAtt: AttachmentRef = {
        id: 'att_pdf_big',
        kind: 'pdf',
        name: 'manual.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2_400_000,
        diskPath: join(dir, 'manual.pdf'),
        extractedPath: largePdfExtracted,
        inlineText: '第一章：系统架构总览（节选）',
        pageCount: 64,
        estimatedTokens: 180,
      }

      let sentUserContent = ''
      const store = SessionStore.create(join(dir, 'docs.jsonl'), dir)
      const engine = new AgentEngine({
        session: store,
        binding: { model: DEEPSEEK_MODEL, token: DUMMY_TOKEN, thinkingLevel: 'off' },
        cwd: dir,
        artifactDir: join(dir, 'art'),
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> }
          sentUserContent = body.messages.find((m) => m.role === 'user')?.content ?? ''
          return sseResponse(makeDeepSeekSse('已收到全部文档附件'))
        },
      })

      const res = await engine.prompt('请阅读这些附件', [smallTextAtt, largeTextAtt, smallPdfAtt, largePdfAtt])
      expect(res.stopReason).toBe('stop')

      // 小文本与小 PDF 直接完整内联（不含 truncated="true"）
      expect(sentUserContent).toContain(`<attachment name="small.ts" kind="text" path="${smallTsPath}">\nexport const magicNumber = 42\n\n</attachment>`)
      expect(sentUserContent).toContain(`<attachment name="brief.pdf" kind="pdf" path="${smallPdfExtracted}">\n易拓设计简报：核心目标是跨模型零损切换。\n</attachment>`)

      // 大文本与大 PDF 给出预览 + 完整路径 + 行数/页数 + read 工具指引
      expect(sentUserContent).toContain(`name="server.log" kind="text" path="${bigLogPath}"`)
      expect(sentUserContent).toContain('400 行')
      expect(sentUserContent).toContain(`name="manual.pdf" kind="pdf" path="${largePdfExtracted}"`)
      expect(sentUserContent).toContain('64 页')
      expect(sentUserContent).toContain('read 工具')
      expect(sentUserContent).toContain('第一章：系统架构总览（节选）')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('estimateMessagesTokens 防重复计费，estimateTurnCostLocal 附加图片与文本附件后预估金额严格上升', async () => {
    const imgAtt: AttachmentRef = {
      id: 'att_cost_img',
      kind: 'image',
      name: 'ui.png',
      mimeType: 'image/png',
      sizeBytes: 350_000,
      diskPath: '/tmp/ui.png',
      width: 1440,
      height: 900,
      estimatedTokens: 1800,
    }
    const imgDefaultAtt: AttachmentRef = {
      id: 'att_cost_img_default',
      kind: 'image',
      name: 'raw.png',
      mimeType: 'image/png',
      sizeBytes: 120_000,
      diskPath: '/tmp/raw.png',
      estimatedTokens: 0,
    }
    const txtAtt: AttachmentRef = {
      id: 'att_cost_txt',
      kind: 'text',
      name: 'spec.md',
      mimeType: 'text/markdown',
      sizeBytes: 4096,
      diskPath: '/tmp/spec.md',
      inlineText: 'hello world',
      estimatedTokens: 950,
    }

    // 1. estimateMessagesTokens 计入 attachments 且不与已装配的 ImageBlock 重复计费
    const plainMsgTokens = estimateMessagesTokens([{ role: 'user', content: '请检查', timestamp: 1 }])
    const refMsgTokens = estimateMessagesTokens([
      { role: 'user', content: '请检查', attachments: [imgAtt, txtAtt], timestamp: 1 },
    ])
    expect(refMsgTokens).toBe(plainMsgTokens + 1800 + 950)

    const assembledMsgTokens = estimateMessagesTokens([
      {
        role: 'user',
        content: [
          { type: 'text', text: '请检查' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        ],
        attachments: [imgAtt],
        timestamp: 1,
      },
    ])
    // 已有 ImageBlock 计 1200，不再叠加 imgAtt 的 1800
    expect(assembledMsgTokens).toBe(plainMsgTokens + 1200)

    // 2. estimateTurnCostLocal 附加附件后输入 Token 与预估金额严格上升
    const catalog = {
      ratesByModel: {},
      groupRatios: { default: 1 },
      fetchedAt: new Date().toISOString(),
      source: 'fallback-table' as const,
    }
    const baseEst = estimateTurnCostLocal({
      model: CLAUDE_MODEL,
      history: [],
      draftText: '帮我看下这个问题',
      catalog,
    })
    const withAttsEst = estimateTurnCostLocal({
      model: CLAUDE_MODEL,
      history: [],
      draftText: '帮我看下这个问题',
      draftAttachments: [imgAtt, imgDefaultAtt, txtAtt],
      catalog,
    })
    // imgAtt(1800) + imgDefaultAtt(默认 1200) + txtAtt(950) = +3950 tokens
    expect(withAttsEst.estimatedInputTokens - baseEst.estimatedInputTokens).toBe(1800 + 1200 + 950)
    expect(withAttsEst.singleTurnUsd).toBeGreaterThan(baseEst.singleTurnUsd)
    expect(withAttsEst.taskTotalUsd).toBeGreaterThan(baseEst.taskTotalUsd)

    // 3. refineTurnCostWithCheapModel 同步透传 draftAttachments
    const refined = await refineTurnCostWithCheapModel({
      targetModel: CLAUDE_MODEL,
      helperModel: DEEPSEEK_MODEL,
      helperToken: DUMMY_TOKEN,
      history: [],
      draftText: '帮我看下这个问题',
      draftAttachments: [imgAtt, txtAtt],
      catalog,
      fetchImpl: async () =>
        sseResponse(
          makeDeepSeekSse('{"estimatedOutputTokens":600,"estimatedTurns":2,"reason":"看图并读文档"}'),
        ),
    })
    expect(refined.estimator).toBe('cheap-model-refined')
    expect(refined.estimatedInputTokens).toBe(baseEst.estimatedInputTokens + 1800 + 950)
  })
})
