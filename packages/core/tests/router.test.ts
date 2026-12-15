import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentEngine,
  computeModelPoolTopology,
  createFallbackPricingCatalog,
  routeTurnLocal,
  inferModelDescriptor,
  selectCheapHelperModel,
  routeTurnSmart,
  SessionStore,
  TokenCircuitBreaker,
  type ActiveModelBinding,
  type CanonicalMessage,
  type ModelDescriptor,
  type PricingCatalog,
  type TokenPoolEntry,
  type ToolDefinition,
} from '../src'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeModel(
  id: string,
  vendor: ModelDescriptor['vendor'],
  tokenId: string,
  tokenGroup = 'default',
  supportsVision = vendor !== 'deepseek',
): ModelDescriptor {
  return {
    id,
    displayName: id,
    vendor,
    protocol:
      vendor === 'codex'
        ? 'openai-responses'
        : vendor === 'claude'
          ? 'anthropic-messages'
          : vendor === 'deepseek'
            ? 'deepseek-chat'
            : 'openai-chat',
    supportedEndpoints: ['openai'],
    supportsServerCompact: vendor === 'codex',
    supportsReasoning: true,
    supportsVision,
    contextWindow: vendor === 'claude' ? 200_000 : 128_000,
    tokenId,
    tokenLabel: tokenId,
    tokenGroup,
  }
}

describe('异构多令牌智能路由与熔断器', () => {
  const catalog: PricingCatalog = {
    ...createFallbackPricingCatalog(),
    groupRatios: { default: 1.0, discount: 0.5, premium: 2.0 },
  }

  const pool: ModelDescriptor[] = [
    makeModel('claude-fable-5', 'claude', 'tok-premium', 'premium', true),
    makeModel('claude-fable-5', 'claude', 'tok-discount', 'discount', true),
    makeModel('gpt-5.4', 'codex', 'tok-codex', 'default', true),
    makeModel('deepseek-v4.1', 'deepseek', 'tok-ds', 'default', false),
    makeModel('deepseek-v4.1-flash', 'deepseek', 'tok-ds', 'default', false),
  ]

  it('同名快模选低倍率连接，显式的模型偏好不受发现顺序影响', () => {
    const premium = makeModel('deepseek-v4.1-flash', 'deepseek', 'tok-1', 'premium')
    const discount = makeModel('deepseek-v4.1-flash', 'deepseek', 'tok-2', 'discount')
    expect(selectCheapHelperModel([premium, discount], catalog)?.tokenId).toBe('tok-2')
    expect(selectCheapHelperModel([pool[0]!, pool[1]!, discount], catalog, 'claude-fable-5')?.tokenId).toBe('tok-discount')
  })

  it('指定 Claude 辅助连接后，同名低价组不能接收精估、压缩或轻量请求', () => {
    const official = makeModel('claude-sonnet-4-6', 'claude', 'official', 'premium')
    const other = makeModel(official.id, 'claude', 'other', 'discount')
    const lead = makeModel('claude-opus-4', 'claude', 'lead', 'premium')
    const options = {
      preferredBrainModelId: lead.id, preferredBrainTokenId: lead.tokenId,
      preferredHelperModelId: official.id, preferredHelperTokenId: official.tokenId,
    }
    for (const models of [[other, official, lead], [lead, official, other]]) {
      expect(selectCheapHelperModel(models, catalog, official.id, official.tokenId)).toBe(official)
      expect(computeModelPoolTopology(models, catalog, options).dispatcher).toBe(official)
      expect(routeTurnLocal({
        ...options, mode: 'auto', currentModel: lead, currentThinking: 'off',
        history: [], models, catalog, draftText: '翻译这个词',
      }).decision.targetModel).toBe(official)
    }
    expect(selectCheapHelperModel([other, lead], catalog, official.id, official.tokenId)).toBeUndefined()
    expect(computeModelPoolTopology([other, lead], catalog, options).dispatcher).toBe(lead)
    const cheap = pool[4]!
    expect(computeModelPoolTopology([other, lead, cheap], catalog, options).dispatcher).toBe(cheap)
    expect(computeModelPoolTopology([other, lead, cheap, official], catalog, {
      ...options, unhealthyTokenIds: new Set([official.tokenId]),
    }).dispatcher).toBe(cheap)
    expect(computeModelPoolTopology([other, official, lead], catalog, {
      ...options, unhealthyTokenIds: new Set([official.tokenId]),
    }).dispatcher).toBe(lead)
  })

  it.each(['auto', 'brain-collab'] as const)('%s 主连接冷却、移除或之前用了别的连接时，不走同名组', mode => {
    const [chosen, other, fallback] = [pool[0]!, pool[1]!, pool[3]!]
    const input = {
      mode, catalog, draftText: '继续分析',
      currentModel: other, currentThinking: 'off' as const,
      history: [{ role: 'user' as const, content: '测试'.repeat(15000), timestamp: 1 }],
      lastAssistantModel: { vendor: other.vendor, modelId: other.id, tokenId: other.tokenId },
      preferredBrainModelId: chosen.id, preferredBrainTokenId: chosen.tokenId,
    }
    expect(routeTurnLocal({ ...input, models: [other, chosen] }).decision.targetModel).toBe(chosen)
    expect(routeTurnLocal({
      ...input, models: [chosen, other, fallback], unhealthyTokenIds: new Set([chosen.tokenId]),
    }).decision.targetModel).toBe(fallback)
    expect(() => routeTurnLocal({ ...input, models: [other] })).toThrow('指定连接不可用')
    expect(routeTurnLocal({ ...input, mode: 'manual', models: [other] }).decision.targetModel).toBe(other)
  })

  it('低价主模型不借同名便宜连接替代指定的高价辅助模型', () => {
    const main = makeModel('claude-sonnet-4-6', 'claude', 'primary')
    const other = makeModel('claude-sonnet-4-5', 'claude', 'cheap', 'discount')
    const helper = makeModel(other.id, 'claude', 'chosen', 'premium')
    const topology = computeModelPoolTopology([main, helper, other], catalog, {
      preferredBrainModelId: main.id, preferredBrainTokenId: main.tokenId,
      preferredHelperModelId: helper.id, preferredHelperTokenId: helper.tokenId,
    })
    expect(topology.dispatcher).toBe(main)
    expect(topology.worker).toBe(main)
  })

  it('发现中剔除仅生图、向量、重排和音频模型，保留图文对话模型', () => {
    const token: TokenPoolEntry = { id: 'x', label: 'test', group: 'default', source: 'manual',
      apiKey: 'dummy-test-value', baseUrl: 'http://localhost/v1' }
    for (const id of ['gpt-image-2.5-sunburst', 'text-embedding-3-large', 'bge-reranker-v2', 'whisper-1', 'tts-1-hd']) {
      expect(inferModelDescriptor({ id }, token)).toBeNull()
    }
    expect(inferModelDescriptor({ id: 'gpt-6.3-astra' }, token)?.supportsVision).toBe(true)
  })

  it('从多令牌池自动推选顶级大脑（同模型优先选分组折扣更低令牌）、主力执行与反射分流', () => {
    const topo = computeModelPoolTopology(pool, catalog)
    expect(topo.isHeterogeneous).toBe(true)
    expect(topo.brain?.id).toBe('claude-fable-5')
    expect(topo.brain?.tokenId).toBe('tok-discount')
    expect(topo.dispatcher?.id).toBe('deepseek-v4.1-flash')
    expect(topo.worker?.id).toBe('deepseek-v4.1')
    expect(topo.visionFallback?.supportsVision).toBe(true)
  })

  it('支持用户显式指定规划大脑与熔断器自动摘除故障令牌', () => {
    let now = 1_000
    const cb = new TokenCircuitBreaker(() => now)
    cb.recordFailure('tok-discount', 402, 'insufficient_quota')
    expect(cb.isOpen('tok-discount')).toBe(true)

    const topo = computeModelPoolTopology(pool, catalog, {
      unhealthyTokenIds: cb.getUnhealthyTokenIds(),
    })
    // tok-discount 熔断后自动切到备用 tok-premium
    expect(topo.brain?.tokenId).toBe('tok-premium')

    // 冷却 5 分钟后自动半开恢复
    now += 5 * 60_000 + 1
    expect(cb.isOpen('tok-discount')).toBe(false)
  })

  it.each(['auto', 'brain-collab'] as const)('%s 不因排除主模型而把普通任务或规划交给更贵的候选', mode => {
    const main = makeModel('claude-sonnet-4-6', 'claude', 'sonnet')
    const other = makeModel('claude-opus-4', 'claude', 'opus')
    for (const draftText of ['统计本周成交记录', '重构导出模块']) {
      const { decision } = routeTurnLocal({
        mode, models: [main, other], catalog, history: [], draftText, preferredBrainModelId: main.id,
        currentModel: main, currentThinking: 'medium',
      })
      expect(decision.targetModel).toBe(main)
      expect(decision.useArchitectHandoff).toBe(false)
    }
  })

  it('高倍率快模不能抢走更低报价的短任务', () => {
    const fast = makeModel('deepseek-v4.1-flash', 'deepseek', 'vip', 'vip')
    const normal = makeModel('deepseek-v4.1', 'deepseek', 'regular')
    const tariff = { ...catalog, groupRatios: { default: 1, vip: 20 } }
    expect(selectCheapHelperModel([fast, normal], tariff)).toBe(normal)
    const { decision } = routeTurnLocal({
      mode: 'auto', models: [fast, normal], catalog: tariff, history: [], draftText: '翻译这句话',
      currentModel: normal, currentThinking: 'off',
    })
    expect(decision.targetModel).toBe(normal)
  })

  it('报价相近时把规划开销计入委派判断，主模型直接完成更省的任务', () => {
    const main = makeModel('claude-sonnet-4-6', 'claude', 'main')
    const worker = makeModel('claude-sonnet-4-5', 'claude', 'sub', 'discount')
    const { decision } = routeTurnLocal({
      mode: 'brain-collab', models: [main, worker], catalog: { ...catalog, groupRatios: { default: 1, discount: 0.98 } },
      history: [], currentModel: main, preferredBrainModelId: main.id, currentThinking: 'off',
      draftText: '核查表格',
    })
    expect(decision.useArchitectHandoff).toBe(false)
    expect(decision.targetModel).toBe(main)
  })

  it('自动模式的长追问附小文档仍比较原连接的缓存成本', () => {
    const main = makeModel('gpt-5.4', 'codex', 'first')
    const worker = makeModel('claude-sonnet-4-6', 'claude', 'second', 'lower')
    const { decision } = routeTurnLocal({
      mode: 'auto', models: [main, worker], catalog: { ...catalog, groupRatios: { default: 1, lower: 0.6 } },
      history: [{ role: 'user', content: '明细记录'.repeat(10500), timestamp: 1 }],
      currentModel: main, currentThinking: 'off', lastAssistantModel: { vendor: main.vendor, modelId: main.id, tokenId: main.tokenId },
      draftText: '继续核对金额。'.repeat(30),
      attachments: [{ id: 'a', kind: 'text', name: 'bill.csv', mimeType: 'text/csv', sizeBytes: 27, diskPath: 'bill.csv', estimatedTokens: 16 }],
    })
    expect(decision.targetModel).toBe(main)
    expect(decision.strategy).toBe('l0-cache-sticky')
  })

  it('带图片附件硬约束强制路由到视觉模型，绝不误发无视觉 DeepSeek', () => {
    const res = routeTurnLocal({
      mode: 'auto',
      models: pool,
      catalog,
      history: [],
      draftText: '帮我看一下这张报错截图',
      attachments: [
        {
          id: 'att1',
          kind: 'image',
          name: 'err.png',
          mimeType: 'image/png',
          sizeBytes: 10240,
          diskPath: '/tmp/err.png',
          estimatedTokens: 1200,
        },
      ],
      currentModel: pool[3]!,
      currentThinking: 'high',
    })
    expect(res.decision.strategy).toBe('l0-vision')
    expect(res.decision.targetModel.supportsVision).toBe(true)
  })

  it('30k 同档热缓存下小追问触发 Prompt Cache Affinity 粘性保护，不倒赔冷重传税', () => {
    const midPool = [
      makeModel('gpt-5.4', 'codex', 'tok-codex', 'default', true),
      makeModel('claude-sonnet-4-6', 'claude', 'tok-claude', 'default', true),
    ]
    const bigHistory: CanonicalMessage[] = [
      { role: 'user', content: 'x'.repeat(45_000), timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'y'.repeat(45_000) }],
        vendor: 'codex',
        protocol: 'openai-responses',
        model: 'gpt-5.4',
        usage: { inputTokens: 30_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 30_200 },
        stopReason: 'stop',
        timestamp: 2,
      },
    ]
    const res = routeTurnLocal({
      mode: 'auto',
      models: midPool,
      catalog,
      history: bigHistory,
      draftText: '顺手核对上面函数的空值处理',
      currentModel: midPool[0]!,
      currentThinking: 'medium',
      lastAssistantModel: { vendor: 'codex', modelId: 'gpt-5.4' },
    })
    expect(res.decision.strategy).toBe('l0-cache-sticky')
    expect(res.decision.targetModel.id).toBe('gpt-5.4')
  })

  it('大脑协作模式执行「大脑 1 轮极简定盘 → 注入 <architect_plan> → Worker 执行」与 L2 连续报错自动升档', async () => {
    const dir = makeTempDir('yituo-brain-collab-')
    const session = SessionStore.create(join(dir, 's.jsonl'), dir)
    const brainModel = makeModel('claude-fable-5', 'claude', 'tok-brain', 'default', true)
    const workerModel = makeModel('deepseek-v4.1', 'deepseek', 'tok-worker', 'default', false)
    const brainToken: TokenPoolEntry = {
      id: 'tok-brain',
      label: 'Brain',
      group: 'default',
      source: 'manual',
      apiKey: 'sk-brain',
      baseUrl: 'https://www.yituohub.si/v1',
    }
    const workerToken: TokenPoolEntry = {
      id: 'tok-worker',
      label: 'Worker',
      group: 'default',
      source: 'manual',
      apiKey: 'sk-worker',
      baseUrl: 'https://www.yituohub.si/v1',
    }

    const workerBinding: ActiveModelBinding = { model: workerModel, token: workerToken, thinkingLevel: 'medium' }

    let callCount = 0
    const receivedSystems: Array<{ url: string; system: string }> = []
    const mockFetch: typeof fetch = async (url, init) => {
      callCount++
      const urlStr = String(url)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>

      // 第 1 次：大脑定盘（Anthropic /v1/messages）
      if (urlStr.includes('/v1/messages') && callCount === 1) {
        const sys = JSON.stringify(body.system ?? '')
        receivedSystems.push({ url: urlStr, system: sys })
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: 'm1',
              type: 'message',
              role: 'assistant',
              model: 'claude-fable-5',
              content: [],
              usage: { input_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
            },
          })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: JSON.stringify({ executor: 'worker', plan: '重构路由模块，核查缓存与冷却逻辑。', access: 'workspace', verify: 'none', maxTurns: 4 }) } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { input_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 32 },
          })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        ].join('')
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }

      // 第 2、3 次：Worker 连续 2 轮工具调用报错，触发 L2 Cascade Escalation
      if (urlStr.includes('/v1/chat/completions')) {
        const msgs = (body.messages as Array<{ role?: string; content?: string }>) ?? []
        const sys = msgs.find((m) => m.role === 'system')?.content ?? ''
        receivedSystems.push({ url: urlStr, system: sys })
        const sse = [
          `data: ${JSON.stringify({
            id: `c_${callCount}`,
            object: 'chat.completion.chunk',
            model: 'deepseek-v4.1',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_fail_${callCount}`,
                      type: 'function',
                      function: { name: 'flaky', arguments: '{}' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `c_${callCount}`,
            object: 'chat.completion.chunk',
            model: 'deepseek-v4.1',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }

      // 第 4 次：升档至大脑模型收尾完成
      const sys = JSON.stringify(body.system ?? '')
      receivedSystems.push({ url: urlStr, system: sys })
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'm2',
            type: 'message',
            role: 'assistant',
            model: 'claude-fable-5',
            content: [],
            usage: { input_tokens: 160, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
          },
        })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '大脑已接管并完成修复。' } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { input_tokens: 160, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 18 },
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ].join('')
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }

    const flakyTool: ToolDefinition = {
      name: 'flaky',
      label: 'Flaky',
      description: 'always fails to trigger L2 escalation',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: 'boom' }], isError: true }),
    }

    const engine = new AgentEngine({
      session,
      binding: workerBinding,
      cwd: dir,
      artifactDir: join(dir, 'art'),
      tools: [flakyTool],
      fetchImpl: mockFetch,
    })

    const routePhases: string[] = []
    engine.subscribe((e) => {
      if (e.type === 'route_decision') routePhases.push(e.phase)
    })

    const decision = await routeTurnSmart({
      mode: 'brain-collab',
      models: [brainModel, workerModel],
      catalog,
      history: [],
      draftText: '重构跨文件路由状态机',
      currentModel: workerModel,
      currentThinking: 'medium',
    })

    expect(decision.useArchitectHandoff).toBe(true)
    const run = await engine.prompt('重构跨文件路由状态机', undefined, {
      routing: { mode: 'brain-collab', models: [brainModel, workerModel], tokensPool: [brainToken, workerToken], catalog },
    })

    expect(run.stopReason).toBe('stop')
    expect(routePhases).toEqual(['architect_planning', 'architect_ready', 'escalated'])
    // Worker 收到了大脑输出的 <architect_plan>
    expect(receivedSystems[1]?.system).toContain('<architect_plan>')
    expect(receivedSystems[1]?.system).toContain('重构路由模块')
    // 最终自动升档切换为大脑模型
    expect(engine.activeBinding.model.id).toBe('claude-fable-5')
  })
})
