import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentEngine,
  computeModelPoolTopology,
  createFallbackPricingCatalog,
  routeTurnLocal,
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

describe('v1.1 异构多令牌智能大脑路由与熔断器', () => {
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

    const brainBinding: ActiveModelBinding = { model: brainModel, token: brainToken, thinkingLevel: 'high' }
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
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '1) 目标：重构路由模块 2) 文件：src/router.ts 3) 验收：bun test' } })}\n\n`,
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
      routeDecision: decision,
      architectBinding: brainBinding,
      escalationBinding: brainBinding,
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
