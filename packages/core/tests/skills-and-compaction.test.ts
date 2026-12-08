import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentEngine,
  compactSessionClientPiDetailed,
  createFallbackPricingCatalog,
  estimateInvokedSkillsTokens,
  estimateTurnCostLocal,
  loadSkillCatalog,
  matchSkillsByKeywords,
  parseLeadingSlashCommand,
  searchSlashItems,
  SessionStore,
  toSkillDescriptor,
  toSkillInvocationRef,
  type ActiveModelBinding,
  type CompactionProgressPayload,
} from '../src'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeMockBinding(modelId = 'deepseek-v4.1'): ActiveModelBinding {
  return {
    model: {
      id: modelId,
      displayName: modelId,
      vendor: 'deepseek',
      protocol: 'deepseek-chat',
      supportedEndpoints: ['openai'],
      supportsServerCompact: false,
      supportsReasoning: true,
      supportsVision: false,
      contextWindow: 128_000,
      tokenId: 'primary',
      tokenLabel: '默认令牌',
      tokenGroup: 'default',
    },
    token: {
      id: 'primary',
      label: '默认令牌',
      group: 'default',
      source: 'device-auth',
      apiKey: 'sk-test-token',
      baseUrl: 'https://www.yituohub.si/v1',
    },
    thinkingLevel: 'off',
  }
}

describe('内置 Pstack 与热门 Skill 注册表、关键词匹配与按需注入', () => {
  const pluginsDir = resolve(__dirname, '../../../resources/plugins')

  it('外置插件目录包含 MIT LICENSE、10 个精选 Pstack 命令、6 个热门 Skill 与 3 个工作台命令', () => {
    expect(existsSync(join(pluginsDir, 'pstack', 'LICENSE'))).toBe(true)

    const entries = loadSkillCatalog({ builtinPluginsDir: pluginsDir })
    const pstackCommands = entries.filter((e) => e.source === 'pstack').map((e) => e.command)
    const builtinSkills = entries.filter((e) => e.source === 'builtin-skill').map((e) => e.command)
    const actions = entries.filter((e) => e.source === 'builtin-action').map((e) => e.command)

    expect(pstackCommands.sort()).toEqual([
      'architect',
      'blast-radius',
      'how',
      'interrogate',
      'poteto',
      'sharpen',
      'tdd',
      'teach',
      'unslop',
      'why',
    ])
    expect(builtinSkills.sort()).toEqual(['commit', 'debug', 'doc', 'refactor', 'review', 'test'])
    expect(actions.sort()).toEqual(['clear', 'compact', 'memory'])

    for (const item of entries) {
      expect(item.oneLiner.trim().length).toBeGreaterThan(4)
      expect(item.oneLiner.trim().length).toBeLessThanOrEqual(40)
    }
  })

  it('关键词触发器正样本精准命中、日常闲聊与代码块/URL 负样本零误触', () => {
    const descriptors = loadSkillCatalog({ builtinPluginsDir: pluginsDir }).map(toSkillDescriptor)

    // 正样本
    expect(matchSkillsByKeywords('帮我审查一下这段 TypeScript 代码', descriptors)[0]?.skill.command).toBe('review')
    expect(matchSkillsByKeywords('请做个 code review 看看边界问题', descriptors)[0]?.skill.command).toBe('review')
    expect(matchSkillsByKeywords('排查报错：Cannot read properties of undefined', descriptors)[0]?.skill.command).toBe('debug')
    expect(matchSkillsByKeywords('给登录模块补单测覆盖边界条件', descriptors)[0]?.skill.command).toBe('test')
    expect(matchSkillsByKeywords('帮我重构代码拆解过长函数', descriptors)[0]?.skill.command).toBe('refactor')
    expect(matchSkillsByKeywords('根据改动帮我写commit 信息', descriptors)[0]?.skill.command).toBe('commit')
    expect(matchSkillsByKeywords('帮我写技术方案梳理一下状态流', descriptors)[0]?.skill.command).toBe('doc')

    // 负样本（普通闲聊、URL、代码块、子词 overview 等均不能误触）
    const negatives = [
      '你好，介绍一下你自己',
      '今天帮我看看项目 overview 架构',
      '打开 https://example.com/code-review 查看说明',
      '这段代码里写着 ```ts\n// code review & debug\nconst x = 1\n```',
      '/sharpen 帮我优化一下需求',
    ]
    for (const sentence of negatives) {
      expect(matchSkillsByKeywords(sentence, descriptors)).toEqual([])
    }
  })

  it('斜杠面板搜索按前缀优先排序，且支持解析前导 /command', () => {
    const descriptors = loadSkillCatalog({ builtinPluginsDir: pluginsDir }).map(toSkillDescriptor)
    const shResults = searchSlashItems('sh', descriptors)
    expect(shResults[0]?.command).toBe('sharpen')

    const parsed = parseLeadingSlashCommand('/sharpen 帮我打磨压缩体验', descriptors)
    expect(parsed?.matched.command).toBe('sharpen')
    expect(parsed?.restText).toBe('帮我打磨压缩体验')
  })

  it('按需单轮注入仅在当轮生效，绝不污染下一轮，且精确计入发前成本预估', async () => {
    const entries = loadSkillCatalog({ builtinPluginsDir: pluginsDir })
    const sharpenEntry = entries.find((e) => e.command === 'sharpen')!
    expect(sharpenEntry).toBeDefined()

    const capturedSystemPrompts: string[] = []
    const mockFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role?: string; content?: string }>
      }
      const sys = parsed.messages?.find((m) => m.role === 'system')?.content ?? ''
      capturedSystemPrompts.push(sys)
      const sse = [
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          model: 'deepseek-v4.1',
          choices: [{ index: 0, delta: { role: 'assistant', content: '收到' }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          model: 'deepseek-v4.1',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        })}\n\n`,
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }

    const dir = makeTempDir('yituo-skill-inject-')
    const session = SessionStore.create(join(dir, 's.jsonl'), dir)
    const binding = makeMockBinding()
    const engine = new AgentEngine({
      session,
      binding,
      cwd: dir,
      artifactDir: join(dir, 'art'),
      fetchImpl: mockFetch,
    })

    // 第 1 轮挂载 /sharpen
    await engine.prompt('优化压缩体验', undefined, {
      skillEntries: [sharpenEntry],
      invokedSkills: [toSkillInvocationRef(toSkillDescriptor(sharpenEntry), 'slash')],
    })
    // 第 2 轮普通追问（不带任何 Skill）
    await engine.prompt('好的，直接开干')

    expect(capturedSystemPrompts).toHaveLength(2)
    expect(capturedSystemPrompts[0]).toContain('<active_skills>')
    expect(capturedSystemPrompts[0]).toContain('command="/sharpen"')
    expect(capturedSystemPrompts[1]).not.toContain('<active_skills>')

    // 验证发前成本预估精确反映挂载 Skill 的 token 增量
    const catalog = createFallbackPricingCatalog()
    const baseEst = estimateTurnCostLocal({
      model: binding.model,
      history: [],
      draftText: '优化压缩体验',
      catalog,
    })
    const withSkillEst = estimateTurnCostLocal({
      model: binding.model,
      history: [],
      draftText: '优化压缩体验',
      catalog,
      extraSystemTokens: estimateInvokedSkillsTokens([sharpenEntry]),
    })
    expect(withSkillEst.estimatedInputTokens).toBeGreaterThan(baseEst.estimatedInputTokens)
  })
})

describe('方案 A 上下文压缩阶段事件流、计量精度与旧 JSONL 兼容性', () => {
  it('消息不足 3 条时返回 noop 与明确原因，不写入空压缩记录', async () => {
    const dir = makeTempDir('yituo-compact-noop-')
    const session = SessionStore.create(join(dir, 's.jsonl'), dir)
    session.appendMessage({ role: 'user', content: '你好', timestamp: Date.now() })
    session.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: '你好，我在。' }],
      vendor: 'deepseek',
      protocol: 'deepseek-chat',
      model: 'deepseek-v4.1',
      usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 20 },
      stopReason: 'stop',
      timestamp: Date.now(),
    })

    const stages: string[] = []
    const res = await compactSessionClientPiDetailed({
      session,
      onProgress: (p) => stages.push(p.stage),
    })

    expect(res.status).toBe('noop')
    expect(res.entry).toBeNull()
    expect(res.reason).toContain('暂无需压缩')
    expect(stages).toEqual(['scanning', 'noop'])
    expect(session.entries.filter((e) => e.type === 'compaction')).toHaveLength(0)
  })

  it('多轮长对话压缩完整发出阶段事件流并记录压前/压后 tokens 与收拢条数', async () => {
    const dir = makeTempDir('yituo-compact-ok-')
    const session = SessionStore.create(join(dir, 's.jsonl'), dir)
    for (let i = 1; i <= 6; i++) {
      session.appendMessage({
        role: 'user',
        content: `第 ${i} 轮详细需求：请排查并优化 src/module-${i}.ts 中的性能瓶颈与边界条件处理。`.repeat(8),
        timestamp: Date.now() + i * 2,
      })
      session.appendMessage({
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: `第 ${i} 轮排查结论：已定位 src/module-${i}.ts 根因并补充单测验证通过。`.repeat(8),
          },
        ],
        vendor: 'deepseek',
        protocol: 'deepseek-chat',
        model: 'deepseek-v4.1',
        usage: { inputTokens: 400, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 600 },
        stopReason: 'stop',
        timestamp: Date.now() + i * 2 + 1,
      })
    }

    const events: CompactionProgressPayload[] = []
    const res = await compactSessionClientPiDetailed({
      session,
      keepRecentTokens: 400,
      onProgress: (p) => events.push(p),
    })

    expect(res.status).toBe('compacted')
    expect(res.entry).not.toBeNull()
    expect(res.tokensBefore).toBeGreaterThan(0)
    expect(res.tokensAfter).toBeGreaterThan(0)
    expect(res.tokensAfter!).toBeLessThan(res.tokensBefore!)
    expect(res.summarizedCount).toBeGreaterThan(0)
    expect(res.entry?.tokensAfter).toBe(res.tokensAfter)
    expect(res.entry?.summarizedCount).toBe(res.summarizedCount)
    expect(res.entry?.summarySource).toBe('deterministic')
    expect(events.map((e) => e.stage)).toEqual(['scanning', 'summarizing', 'writing', 'done'])

    // 重新打开 JSONL 验证字段持久化和兼容读取
    const reopened = SessionStore.open(session.filePath)
    const compEntry = reopened.entries.find((e) => e.type === 'compaction')
    expect(compEntry?.type).toBe('compaction')
    if (compEntry?.type === 'compaction') {
      expect(compEntry.tokensAfter).toBe(res.tokensAfter)
      expect(compEntry.summarizedCount).toBe(res.summarizedCount)
    }
  })

  it('AbortSignal 取消压缩时立即退出且绝不写入脏检查点', async () => {
    const dir = makeTempDir('yituo-compact-abort-')
    const session = SessionStore.create(join(dir, 's.jsonl'), dir)
    for (let i = 0; i < 4; i++) {
      session.appendMessage({ role: 'user', content: `消息 ${i}`, timestamp: Date.now() + i })
    }
    const ac = new AbortController()
    ac.abort()
    const res = await compactSessionClientPiDetailed({
      session,
      signal: ac.signal,
    })
    expect(res.status).toBe('cancelled')
    expect(res.entry).toBeNull()
    expect(session.entries.filter((e) => e.type === 'compaction')).toHaveLength(0)
  })
})
