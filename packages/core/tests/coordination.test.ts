import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentEngine, compactSessionClientPiDetailed, buildDeterministicSummary, findCompactionCutPoint, serializeCompactionTranscript, createFallbackPricingCatalog, emptyUsage, routeTurnLocal, SessionStore,
  transformMessages, validateCanonicalProtocolInvariants, projectRepeatedReads, type CanonicalMessage, type ToolResultMessage,
  type ActiveModelBinding, type AgentEvent, type AgentEngineOptions, type ModelDescriptor, type ToolDefinition,
} from '../src'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(f => { resolve = f })
  return { promise, resolve }
}

function binding(id: string): ActiveModelBinding {
  const model: ModelDescriptor = {
    id, displayName: id, vendor: 'other', protocol: 'openai-chat', supportedEndpoints: [],
    supportsReasoning: false, supportsVision: false, supportsServerCompact: false,
    contextWindow: 128_000, tokenId: id, tokenLabel: id, tokenGroup: 'default',
  }
  return {
    model, thinkingLevel: 'off',
    token: { id, label: id, group: 'default', baseUrl: 'http://localhost/v1', source: 'manual', apiKey: 'dummy-test-value' },
  }
}

const brain = binding('claude-opus-4')
const worker = binding('deepseek-v4.1')
const fast = binding('deepseek-v4.1-flash')
const pool = [brain, worker, fast]
const routing = {
  mode: 'brain-collab' as const,
  models: pool.map(b => b.model),
  tokensPool: pool.map(b => b.token),
  catalog: createFallbackPricingCatalog(),
}
const task = '重构导出模块并验证改动'

type Request = {
  model: string
  messages: { role: string; content: string }[]
  tools?: { function: { name: string } }[]
  max_tokens?: number
}
type Reply = string | { name: string; args: Record<string, unknown> }

function response(model: string, reply: Reply, index: number): Response {
  const text = typeof reply === 'string'
  const delta = text ? { content: reply } : {
    tool_calls: [{ index: 0, id: 'call_' + index, type: 'function',
      function: { name: reply.name, arguments: JSON.stringify(reply.args) } }],
  }
  const data = { id: 'test_' + index, object: 'chat.completion.chunk', model }
  const packets = [
    { ...data, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
    { ...data, choices: [{ index: 0, delta: {}, finish_reason: text ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } },
  ]
  return new Response([...packets.map(p => 'data: ' + JSON.stringify(p)), 'data: [DONE]', ''].join('\n\n'),
    { headers: { 'Content-Type': 'text/event-stream' } })
}

const dirs: string[] = []
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true })
})

function harness(
  responder: (input: Request, n: number, signal?: AbortSignal | null) => Reply | Promise<Reply>,
  params: Pick<AgentEngineOptions, 'maxTurns' | 'tools' | 'requestApproval' | 'onModelResult' | 'sleepImpl' | 'maxStreamRetries'> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'coordination-'))
  dirs.push(dir)
  const session = SessionStore.create(join(dir, 'task.jsonl'), dir)
  const requests: Request[] = []
  const events: AgentEvent[] = []
  const engine = new AgentEngine({
    session, cwd: dir, artifactDir: dir, binding: worker,
    approvalMode: params.requestApproval ? 'ask-write-and-bash' : 'auto-all',
    ...params,
    fetchImpl: async (_, init) => {
      const input: Request = JSON.parse(String(init?.body))
      const n = requests.push(input)
      return response(input.model, await responder(input, n, init?.signal), n)
    },
  })
  engine.subscribe(event => events.push(event))
  return { engine, requests, events, session, dir }
}

function plan(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ executor: 'worker', plan: '先检查导出格式，再核对小数位。', maxTurns: 4,
    access: 'workspace', verify: 'none', ...overrides })
}

describe('一轮任务的生命周期', () => {
  it.each(['error', 'limit', 'abort'] as const)('%s 时退回排队的追问，不发送给下一项任务', async exit => {
    const h = harness((_, n) => {
      if (n > 1) return '新回答'
      h.engine.queueFollowUp('尚未发送的追问')
      if (exit === 'abort') h.engine.abort()
      if (exit === 'limit') return { name: 'read', args: { path: 'missing' } }
      return ''
    }, { maxTurns: 1, maxStreamRetries: 0 })
    const result = await h.engine.prompt('处理当前任务')
    expect(result.pendingFollowUps).toEqual(['尚未发送的追问'])
    expect(h.events.at(-1)).toMatchObject({ type: 'agent_end', pendingFollowUps: ['尚未发送的追问'] })
    expect(h.engine.pendingFollowUpCount).toBe(0)
    await h.engine.prompt('新任务')
    expect(h.requests).toHaveLength(2)
    expect(JSON.stringify(h.requests)).not.toContain('尚未发送的追问')
  })

  it('最后一轮已答完时退回追问，不记为已发送', async () => {
    const h = harness(() => {
      h.engine.queueFollowUp('另一道题')
      return '首题答案'
    }, { maxTurns: 1 })
    const result = await h.engine.prompt('首题')
    expect(result).toMatchObject({ stopReason: 'stop', pendingFollowUps: ['另一道题'] })
    expect(JSON.stringify(h.session.getPathToLeaf())).not.toContain('另一道题')
  })

  it('规划时已占用会话。停止后，迟到的规划不能再启动执行者', async () => {
    const wait = deferred<string>()
    const entered = deferred<void>()
    const h = harness((_, n) => {
      entered.resolve()
      return n === 1 ? wait.promise : '不应执行'
    })
    const run = h.engine.prompt(task, [], { routing })
    await entered.promise
    const wasRunning = h.engine.isRunning
    h.engine.abort()
    wait.resolve(plan())
    const finished = await run
    expect(wasRunning).toBe(true)
    expect(finished.stopReason).toBe('aborted')
    expect(h.requests).toHaveLength(1)
    expect(h.events.filter(e => e.type === 'agent_end')).toHaveLength(1)
    expect(h.engine.isRunning).toBe(false)
  })

  it('同一会话的第二次发送和换模在规划期间都不会抢占运行', async () => {
    const wait = deferred<string>()
    const started = deferred<void>()
    const h = harness((_, n) => {
      started.resolve()
      return n === 1 ? wait.promise : '完成'
    })
    const run = h.engine.prompt(task, [], { routing })
    await started.promise
    const results = await Promise.allSettled([h.engine.prompt('不应写入'), h.engine.switchModel(fast)])
    wait.resolve(plan())
    await run
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(readFileSync(h.session.filePath, 'utf8')).not.toContain('不应写入')
  })

  it('停止待审批操作后，迟到的允许不会写文件', async () => {
    const pending = deferred<'allow-once'>()
    const entered = deferred<void>()
    const h = harness((_, n) => n === 1 ? { name: 'write', args: { path: 'late', content: 'no' } } : '结束',
      { requestApproval: () => { entered.resolve(); return pending.promise } })
    const run = h.engine.prompt('写文件')
    await entered.promise
    h.engine.abort()
    pending.resolve('allow-once')
    expect((await run).stopReason).toBe('aborted')
    expect(() => readFileSync(join(h.dir, 'late'))).toThrow()
    expect(h.requests).toHaveLength(1)
  })

  it('工具开始的同一刻停止，审批通道没有机会再打开', async () => {
    let approvals = 0
    const h = harness(() => ({ name: 'write', args: { path: 'result', content: 'x' } }), {
      requestApproval: async () => { approvals++; return 'allow-once' },
    })
    h.engine.subscribe(event => { if (event.type === 'tool_execution_start') h.engine.abort() })
    expect((await h.engine.prompt(task)).stopReason).toBe('aborted')
    expect(approvals).toBe(0)
    expect(h.events.filter(e => e.type === 'tool_execution_end')).toHaveLength(1)
    expect(() => readFileSync(join(h.dir, 'result'))).toThrow()
  })

  it('会话内授权的命令仅允许同一模型重复运行同一命令', async () => {
    const approvals: string[] = []
    const cmd: ToolDefinition = {
      name: 'bash', label: 'bash', description: '', parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: 'done' }] }),
    }
    const h = harness((_, n) => [4, 6].includes(n) ? '完成' :
      { name: 'bash', args: { command: n === 3 ? 'echo B' : 'echo A' } }, {
      tools: [cmd], requestApproval: async req => { approvals.push(String(req.args.command)); return 'allow-session' },
    })
    await h.engine.prompt(task)
    await h.engine.switchModel(brain)
    await h.engine.prompt(task)
    expect(approvals).toEqual(['echo A', 'echo B', 'echo A'])
  })

  it.each([0, 1])('在本轮明确命令退出码 %i，保留原输出，允许主动要求重跑', async code => {
    let runs = 0
    const tool: ToolDefinition = {
      name: 'bash', label: 'bash', description: '', parameters: { type: 'object', properties: {} },
      execute: async () => {
        runs++
        return { content: [{ type: 'text', text: 'result' }], isError: code !== 0, details: { command: 'check', exitCode: code } }
      },
    }
    const h = harness((_, n) => n < 4 ? { name: 'bash', args: { command: 'check' } } : '完成', { tools: [tool] })
    await h.engine.prompt('同一条命令连续测试三次')
    const tools = h.requests.at(-1)!.messages.filter(m => m.role === 'tool')
    expect(tools.map(m => m.content.includes('exit=' + code))).toEqual([true, true, true])
    expect(tools.every(m => m.content.includes('result'))).toBe(true)
    expect(h.requests.at(-1)!.messages.slice(0, h.requests[1]!.messages.length)).toEqual(h.requests[1]!.messages)
    expect(runs).toBe(3)
    const receipts = h.session.buildProjectedMessages().messages.filter(m => m.role === 'toolResult')
    expect(receipts.map(m => m.content)).toEqual(Array(3).fill([{ type: 'text', text: 'result' }]))
  })

  it('规划中止，手动换模后按明确选择继续，回执不再显示旧模型正在规划', async () => {
    const h = harness((_, n) => n === 1 ? plan() : '继续执行')
    h.engine.subscribe(event => {
      if (event.type === 'route_decision' && event.phase === 'architect_planning') h.engine.abort()
    })
    await h.engine.prompt(task, [], { routing })
    await h.engine.switchModel(fast)
    await h.engine.continueRun()
    expect(h.requests.at(-1)?.model).toBe(fast.model.id)
    expect(h.session.getTurnReceipt()?.route).toMatchObject({ mode: 'manual', modelId: fast.model.id, phase: 'dispatched' })
  })

  it('崩溃留下半行后，下一条消息重启仍可查到', () => {
    const { session } = harness(() => 'ok')
    const first = session.appendMessage({ role: 'user', content: '原始', timestamp: 1 })
    appendFileSync(session.filePath, '{"type":"message"')
    const continued = SessionStore.open(session.filePath)
    const next = continued.appendMessage({ role: 'user', content: '接续', timestamp: 2 })
    expect(SessionStore.open(session.filePath).getPathToLeaf().map(e => e.id)).toEqual([first.id, next.id])
  })
})

describe('由主模型选择执行者', () => {
  it.each(['auto', 'brain-collab'] as const)('%s 无工具任务的规划和执行均不附加工作区目录', async mode => {
    const h = harness((_, n) => n === 1 ? JSON.stringify({ executor: 'worker', plan: '按三个步骤回答' }) : '方案已整理')
    await h.engine.prompt('请重构导出模块并验证改动的方案，只按上述约定列三个步骤。不要使用工具。', [], {
      routing: { ...routing, mode },
    })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id])
    expect(h.requests[0]?.messages[0]?.content).not.toContain('"access"')
    expect(h.requests.map(r => r.tools?.length ?? 0)).toEqual([0, 0])
    expect(h.requests.map(r => r.messages.some(m => m.content.includes(h.dir)))).toEqual([false, false])
  })

  it('工具列表为空也只规划回答，忽略旧规划返回的读取权限', async () => {
    const h = harness((_, n) => n === 1 ? plan({ access: 'read' }) : '完成', { tools: [] })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id])
    expect(h.requests.map(r => r.tools?.length ?? 0)).toEqual([0, 0])
    expect(h.requests.flatMap(r => r.messages).some(m => m.content.includes(h.dir))).toBe(false)
    expect(h.session.latestTurn().findLast(e => e.type === 'route')?.delegation)
      .toMatchObject({ access: 'none', verify: 'none', maxTurns: 1 })
  })

  it('禁用工具时，要求写入验收的计划回退主模型，不产生待核查项', async () => {
    const h = harness((_, n) => n === 1 ? plan({ verify: 'change' }) : '完成')
    await h.engine.prompt(task + '。不要使用工具。', [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, brain.model.id])
    expect(h.requests.every(r => !r.tools?.length)).toBe(true)
    expect(h.session.getTurnReceipt()?.pendingVerification).toBeUndefined()
    expect(h.requests.flatMap(r => r.messages).some(m => m.content.includes(h.dir))).toBe(false)
  })

  it('只禁用本轮工具，下一轮需要读取时才附上目录', async () => {
    const h = harness((_, n) => n === 1 ? '{"executor":"main"}' : '完成')
    await h.engine.prompt(task + '。不要使用工具。', [], { routing })
    expect(h.requests.flatMap(r => r.messages).some(m => m.content.includes(h.dir))).toBe(false)
    await h.engine.prompt('只读：检查导出文件')
    expect(h.requests.at(-1)?.tools?.map(t => t.function.name)).toEqual(['read'])
    expect(h.requests.at(-1)?.messages.some(m => m.content.includes(h.dir))).toBe(true)
  })

  it('仅回答的执行者尝试读文件，主模型接手仍不能读，保留用户给出的路径', async () => {
    const h = harness((_, n) => {
      if (n === 1) return '{"executor":"worker","plan":"沿用用户提供的路径"}'
      if (n === 2) return { name: 'read', args: { path: 'private.txt' } }
      return '原文里的路径为 docs/intro.md'
    })
    writeFileSync(join(h.dir, 'private.txt'), 'private fixture')
    await h.engine.prompt('重构提案里使用 docs/intro.md。仅核对原文路径，不使用工具。', [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, brain.model.id])
    expect(h.requests.every(r => !r.tools?.length)).toBe(true)
    const messages = h.requests.flatMap(r => r.messages).map(m => m.content).join('\n')
    expect(messages).toContain('docs/intro.md')
    expect(messages).toContain('任务已禁用工具')
    expect(messages).not.toContain(h.dir)
    expect(messages).not.toContain('private fixture')
    expect(h.session.getTurnReceipt()?.route?.phase).toBe('escalated')
  })

  it('简单问题只有一条实际请求，工具固定为四个', async () => {
    const h = harness(() => '你好')
    await h.engine.prompt('你好', [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([fast.model.id])
    expect(h.requests[0]?.tools?.map(t => t.function.name)).toEqual(['read', 'write', 'edit', 'bash'])
  })

  it.each(['manual', 'main', 'invalid', 'worker', 'auto'] as const)('%s 遵守本轮明确的只读要求，模型越界请求不会执行', async path => {
    const needsPlan = !['manual', 'auto'].includes(path)
    const h = harness((_, n) => {
      if (needsPlan && n === 1) return path === 'main' ? '{"executor":"main"}' :
        path === 'invalid' ? 'invalid' : plan({ access: 'workspace', verify: 'change' })
      if (n === (needsPlan ? 2 : 1)) return { name: 'write', args: { path: 'blocked', content: 'no' } }
      return '已核对'
    })
    const mode = path === 'manual' || path === 'auto' ? path : 'brain-collab'
    await h.engine.prompt('按上轮项目约定核对金额。只读，回复一行。', [], { routing: { ...routing, mode } })
    const execution = h.requests.slice(needsPlan ? 1 : 0)
    expect(execution.map(req => req.tools?.map(t => t.function.name))).toEqual([['read'], ['read']])
    expect(JSON.stringify(execution[1])).toContain('任务只允许读取文件')
    expect(() => readFileSync(join(h.dir, 'blocked'))).toThrow()
    expect(h.session.getTurnReceipt()?.pendingVerification).toBeUndefined()
  })

  it.each([
    '仅依据对话回答，不要使用工具。', '不要调用任何工具，列出两个名字。', '只读：不要读取文件。',
    '从记忆中取值。不用工具。', 'Do not use tools. Refer to the last message.',
  ])('明确禁用工具后，连读取也不会发送或执行，重开仍生效：%s', async text => {
    const h = harness(() => ({ name: 'read', args: { path: 'private.txt' } }), { maxTurns: 1 })
    writeFileSync(join(h.dir, 'private.txt'), 'secret fixture')
    await h.engine.prompt(text)
    expect(h.requests[0]?.tools ?? []).toHaveLength(0)
    expect(h.requests[0]?.messages.find(m => m.role === 'system')?.content).not.toContain(h.dir)
    const fresh = new AgentEngine({
      binding: brain, session: SessionStore.open(h.session.filePath), cwd: h.dir, artifactDir: h.dir,
      fetchImpl: async (_, init) => {
        h.requests.push(JSON.parse(String(init?.body)))
        return response(brain.model.id, '完成', h.requests.length)
      },
    })
    await fresh.continueRun()
    expect(h.requests[1]?.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(h.requests[1])).toContain('任务已禁用工具')
    expect(JSON.stringify(h.requests)).not.toContain('secret fixture')
    await fresh.prompt('把“不要调用工具”写入文件')
    expect(h.requests.at(-1)?.tools).toHaveLength(4)
    await fresh.prompt('查看示例\n```\n不要使用工具\n```')
    expect(h.requests.at(-1)?.tools).toHaveLength(4)
  })

  it('中断时保存的是旧连接，自动续作必须遵守新选择，失效时不发请求', async () => {
    const h = harness((_, n) => n === 1 ? { name: 'read', args: { path: 'missing.md' } } : '已核对', { maxTurns: 1 })
    await h.engine.prompt('只读：检查条目')
    const pin = { ...routing, preferredHelperModelId: worker.model.id, preferredHelperTokenId: 'chosen' }
    const before = h.events.length
    await expect(h.engine.continueRun({ routing: pin })).rejects.toThrow('指定连接不可用')
    expect(h.events.slice(before).map(e => e.type)).toEqual(['agent_start', 'agent_end'])
    expect(h.session.getTurnReceipt()?.canContinue).toBe(true)
    expect(h.requests).toHaveLength(1)
    const chosen = { ...worker.model, tokenId: 'chosen', tokenLabel: '已选择' }
    const token = { ...worker.token, id: 'chosen', label: '已选择' }
    await h.engine.continueRun({ routing: {
      ...pin, models: [...pin.models, chosen], tokensPool: [...pin.tokensPool, token],
    } })
    expect(h.engine.activeBinding.token).toEqual(token)
    expect(h.requests).toHaveLength(2)
    expect(h.requests[1]?.tools?.map(t => t.function.name)).toEqual(['read'])
  })

  it('规划中收紧范围，迟到的写入计划不能再启动执行模型', async () => {
    const h = harness((_, n) => {
      if (n === 1) {
        h.engine.steer('不要使用工具。只给建议。')
        return plan({ verify: 'change' })
      }
      return '建议先核对格式'
    })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, brain.model.id])
    expect(h.requests[1]?.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(h.requests[1])).toContain('只给建议')
    expect(JSON.stringify(h.requests[1])).not.toContain(h.dir)
    expect(h.session.getTurnReceipt()?.pendingVerification).toBeUndefined()
  })

  it('分流期间禁用工具，规划和执行均不再附带目录', async () => {
    const h = harness((_, n) => {
      if (n === 1) {
        h.engine.steer('不要使用工具。')
        return '{"complexity":5}'
      }
      return n === 2 ? '{"executor":"main"}' : '建议已整理'
    })
    await h.engine.prompt('核对各模块的实际行为，整理相关约束。'.repeat(13), [], { routing: { ...routing, mode: 'auto' } })
    expect(h.requests.map(r => r.model)).toEqual([fast.model.id, brain.model.id, brain.model.id])
    expect(JSON.stringify(h.requests.slice(1))).not.toContain(h.dir)
    expect(h.requests[2]?.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(h.requests[2])).toContain('不要使用工具')
  })

  it('等待重试时禁用工具，下次请求先吸收纠偏，不额外补发一轮', async () => {
    const h = harness((_, n) => n === 1 ? '' : '仅供参考', {
      maxStreamRetries: 1,
      sleepImpl: async () => {
        h.engine.steer('不要使用工具。')
        return true
      },
    })
    const summary = await h.engine.prompt('总结给出的文字')
    expect(h.requests).toHaveLength(2)
    expect(h.requests[0]?.tools).toHaveLength(4)
    expect(h.requests[1]?.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(h.requests[1])).not.toContain(h.dir)
    expect(JSON.stringify(h.requests[1])).toContain('不要使用工具')
    expect(summary.messagesAdded).toBe(3)
    expect(h.session.getTurnReceipt()?.calls.map(c => c.kind)).toEqual(['retry', 'assistant'])
  })

  it('委派中禁用工具，接手和续作都只说明缺少证据，不补跑测试', async () => {
    const h = harness((_, n) => {
      if (n === 1) return plan({ verify: 'test' })
      if (n === 2) {
        h.engine.steer('不要使用工具。仅说明现状。')
        return '全部通过'
      }
      return '未验证'
    })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, brain.model.id])
    expect(h.session.getTurnReceipt()).toMatchObject({ pendingVerification: 'test', canContinue: true })
    await h.engine.continueRun({ routing })
    expect(h.requests).toHaveLength(4)
    for (const request of h.requests.slice(2)) {
      expect(request.tools ?? []).toHaveLength(0)
      const text = JSON.stringify(request)
      expect(text).toContain('仅说明现状')
      expect(text).toContain('未验证')
      expect(text).not.toContain('请验证')
      expect(text).not.toContain('全部通过')
      expect(text).not.toContain(h.dir)
    }
  })

  it.each(['error', 'abort', 'deny'] as const)('%s 结束也保留追加限制，重开续作遵守，独立任务不继承', async exit => {
    const h = harness((_, n) => {
      if (n > 1) return '完成'
      if (exit === 'deny') return { name: 'write', args: { path: 'not-written', content: 'x' } }
      h.engine.steer('不要使用工具。')
      if (exit === 'abort') h.engine.abort()
      return ''
    }, {
      maxStreamRetries: 0,
      requestApproval: async () => {
        h.engine.steer('不要使用工具。')
        return 'deny'
      },
    })
    const result = await h.engine.prompt('处理文件')
    expect(result.stopReason).toBe(exit === 'error' ? 'error' : 'aborted')
    expect(h.engine.pendingSteerCount).toBe(0)
    expect(h.requests).toHaveLength(1)
    expect(() => readFileSync(join(h.dir, 'not-written'))).toThrow()
    const session = SessionStore.open(h.session.filePath)
    expect(session.latestTurn().filter(e => e.type === 'message' && e.message.role === 'user' && e.message.intent === 'steer')).toHaveLength(1)
    const next = new AgentEngine({
      session, binding: worker, cwd: h.dir, artifactDir: h.dir,
      fetchImpl: async (_, init) => {
        h.requests.push(JSON.parse(String(init?.body)))
        return response(worker.model.id, '完成', h.requests.length)
      },
    })
    await next.continueRun()
    expect(h.requests[1]?.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(h.requests[1])).toContain('不要使用工具')
    await h.engine.prompt('查看文件')
    expect(h.requests.at(-1)?.tools).toHaveLength(4)
  })

  it('工具回合中禁止测试，直接交回主模型说明未验证，不额外调用执行者', async () => {
    const h = harness((_, n) => {
      if (n === 1) return plan({ verify: 'test' })
      if (n === 2) {
        h.engine.steer('不要使用工具。')
        return { name: 'read', args: { path: 'forbidden' } }
      }
      return '未验证'
    })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, brain.model.id])
    expect(h.requests[2]?.tools ?? []).toHaveLength(0)
    const last = JSON.stringify(h.requests[2])
    expect(last).not.toContain('<architect_plan>')
    expect(last).toContain('未验证')
    expect(h.session.getTurnReceipt()?.pendingVerification).toBe('test')
  })

  it('只读委派途中追加不读文件，当前、后续与重开均不能读', async () => {
    const h = harness((_, n) => {
      if (n === 1) return plan({ access: 'read' })
      if (n === 2) {
        h.engine.steer('不要读取文件。')
        return { name: 'read', args: { path: 'restricted' } }
      }
      if (n === 3) h.engine.abort()
      return '完成'
    })
    writeFileSync(join(h.dir, 'restricted'), 'hidden data')
    await h.engine.prompt(task, [], { routing })
    expect(h.requests[1]?.tools?.map(t => t.function.name)).toEqual(['read'])
    expect(h.requests[2]?.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(h.requests[2])).toContain('任务已禁用工具')
    const next = new AgentEngine({
      binding: worker, session: SessionStore.open(h.session.filePath), cwd: h.dir, artifactDir: h.dir,
      fetchImpl: async (_, init) => {
        h.requests.push(JSON.parse(String(init?.body)))
        return response(worker.model.id, '完成', h.requests.length)
      },
    })
    await next.continueRun({ routing })
    expect(h.requests[3]?.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(h.requests)).not.toContain('hidden data')
  })

  it('等审批时改成只读，随后收到的同意不能写入或沿用该授权', async () => {
    let approvals = 0
    const h = harness((_, n) => n === 1 || n === 3
      ? { name: 'write', args: { path: 'file.txt', content: 'value' } } : '完成', {
      requestApproval: async () => {
        if (++approvals === 1) h.engine.steer('只读。')
        return 'allow-session'
      },
    })
    await h.engine.prompt('写入文件')
    expect(() => readFileSync(join(h.dir, 'file.txt'))).toThrow()
    expect(h.requests.at(-1)?.tools?.map(t => t.function.name)).toEqual(['read'])
    await h.engine.prompt('写入文件')
    expect(approvals).toBe(2)
    expect(readFileSync(join(h.dir, 'file.txt'), 'utf8')).toBe('value')
  })

  it('只读中断后重开并换模型仍受限，后续独立任务不继承限制', async () => {
    const h = harness(() => ({ name: 'read', args: { path: 'missing.md' } }), { maxTurns: 1 })
    await h.engine.prompt('只读：检查条目')
    const seen: Request[] = []
    const fresh = new AgentEngine({
      binding: brain, session: SessionStore.open(h.session.filePath), cwd: h.dir, artifactDir: h.dir,
      fetchImpl: async (_, init) => {
        seen.push(JSON.parse(String(init?.body)))
        return response(brain.model.id, '已检查', seen.length)
      },
    })
    await fresh.continueRun()
    expect(seen[0]?.tools?.map(t => t.function.name)).toEqual(['read'])
    for (const task of ['把文档改成只读。', '文档标题使用“只读”，请写入文件。', '只读取第一行再改写', '请保存以下示例\n\x60\x60\x60\n只读\n\x60\x60\x60']) {
      await fresh.prompt(task)
      expect(seen.at(-1)?.tools).toHaveLength(4)
    }
  })

  it('只读上下文不重复提供编辑和命令指引，也不更改下一轮', async () => {
    const h = harness(() => '完成')
    await h.engine.prompt('只读：核对报表')
    const system = h.requests[0]?.messages.find(m => m.role === 'system')?.content
    expect(system).toContain('只可读取')
    expect(system).not.toMatch(/write|edit|bash/)
    await h.engine.prompt('创建报表')
    expect(h.requests[1]?.messages.find(m => m.role === 'system')?.content).toContain('write')
  })

  it('主模型兼任快速模型时，选择 fast 不会暗中调用另一个模型', async () => {
    const h = harness((_, n) => n === 1 ? plan({ executor: 'fast', access: 'read' }) : '核对完成')
    await h.engine.prompt(task, [], { routing: { ...routing, preferredHelperModelId: brain.model.id } })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, brain.model.id])
    expect(h.requests[1]?.tools?.map(t => t.function.name)).toEqual(['read'])
    expect(h.session.getTurnReceipt()?.route).toMatchObject({
      modelId: brain.model.id, tier: 'brain', reason: '主模型只读',
    })
  })

  it('主模型就是快速模型时只列出不同的执行者，只读计划采用匹配的示例', async () => {
    const h = harness((_, n) => n === 1 ? plan({ access: 'read' }) : '核对完成')
    await h.engine.prompt('只读：请委派给不同的执行模型核对账单。', [], {
      routing: { ...routing, preferredHelperModelId: brain.model.id },
    })
    const instructions = h.requests[0]!.messages.map(m => m.content).join('\n')
    expect(instructions).toContain('worker=' + worker.model.id)
    expect(instructions).not.toContain('fast=')
    expect(instructions).not.toContain('workspace')
    expect(instructions).toContain('"access":"read"')
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id])
    expect(h.requests[1]?.tools?.map(t => t.function.name)).toEqual(['read'])
  })

  it('主模型能改派只读快模，禁止执行未获授权的写入', async () => {
    const h = harness((_, n) => {
      if (n === 1) return plan({ executor: 'fast', access: 'read' })
      if (n === 2) return { name: 'write', args: { path: 'unexpected', content: 'no' } }
      return '核对完成'
    })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, fast.model.id, fast.model.id])
    expect(h.requests[0]?.tools ?? []).toEqual([])
    expect(h.requests[0]?.max_tokens).toBeLessThanOrEqual(400)
    expect(JSON.stringify(h.requests[0])).toContain('worker=deepseek-v4.1')
    expect(JSON.stringify(h.requests[0])).toContain('fast=deepseek-v4.1-flash')
    expect(h.requests[1]?.tools?.map(t => t.function.name)).toEqual(['read'])
    expect(JSON.stringify(h.requests[1])).toContain('先检查导出格式')
    expect(() => readFileSync(join(h.dir, 'unexpected'))).toThrow()
    expect(readFileSync(h.session.filePath, 'utf8')).not.toContain('dummy-test-value')
  })

  it.each(['{"executor":"main"}', '计划不完整', plan({ executor: '未配置模型' })])('直做或无效计划均由主模型执行 %s', async decision => {
    const h = harness((_, n) => n === 1 ? decision : '完成')
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, brain.model.id])
    expect(JSON.stringify(h.requests[1])).not.toContain('<architect_plan>')
  })

  it('分流、规划、执行都按实际请求的连接更新健康度', async () => {
    const observed: string[] = []
    const h = harness((_, n) => n === 1 ? '{"complexity":5}' : n === 2 ? plan() : '完成',
      { onModelResult: id => observed.push(id) })
    await h.engine.prompt('核对各模块的实际行为，整理相关约束。'.repeat(13), [], { routing: { ...routing, mode: 'auto' } })
    expect(observed).toEqual([fast.token.id, brain.token.id, worker.token.id])
  })

  it('不展示缺少测试回执的口头结论', async () => {
    const h = harness((_, n) => n === 1 ? plan({ verify: 'test' }) : n === 2 ? '全部通过，无需核查' : '仍需测试')
    await h.engine.prompt(task, [], { routing })
    const streamed = h.events.flatMap(e => e.type === 'message_delta' && e.kind === 'text' ? [e.delta] : []).join('')
    expect(streamed).not.toContain('全部通过')
    expect(streamed).toContain('仍需测试')
    expect(h.session.getTurnReceipt()).toMatchObject({ pendingVerification: 'test', canContinue: true })
    expect(SessionStore.open(h.session.filePath).getTurnReceipt()?.pendingVerification).toBe('test')
    expect(JSON.stringify(h.session.getPathToLeaf())).not.toContain('全部通过')
  })

  it('没有指定的测试回执时交回主模型一次，不把口头结论当成通过', async () => {
    const h = harness((_, n) => n === 1 ? plan({ verify: 'test' }) : '已通过')
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, brain.model.id])
    expect(JSON.stringify(h.requests[2])).toContain('验证')
  })

  it('主模型补跑测试后，真实结果能解除待验证状态', async () => {
    const bash: ToolDefinition = {
      name: 'bash', label: '命令', description: '', parameters: { type: 'object', properties: {} },
      execute: async () => ({
        content: [{ type: 'text', text: '通过' }], details: { command: 'bun test', exitCode: 0 },
      }),
    }
    const h = harness((_, n) => n === 1 ? plan({ verify: 'test' }) :
      n === 3 ? { name: 'bash', args: { command: 'bun test' } } : '完成', { tools: [bash] })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, brain.model.id, brain.model.id])
    expect(h.session.getTurnReceipt()?.pendingVerification).toBeUndefined()
    expect(h.session.getTurnReceipt()?.canContinue).toBe(false)
  })

  it('总预算只剩三轮时给主模型保留检查结果与回答的机会', async () => {
    const h = harness((_, n) => n === 1 ? plan({ maxTurns: 6 }) : n < 4 ?
      { name: 'read', args: { path: 'data.csv' } } : '核对完成', { maxTurns: 3 })
    writeFileSync(join(h.dir, 'data.csv'), 'R1,77')
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, brain.model.id, brain.model.id])
    expect(h.session.getTurnReceipt()).toMatchObject({ stopReason: 'stop', route: { phase: 'escalated' } })
  })

  it('主模型接手后沿用只读边界，连续核对时不会再次裁剪早期对话', async () => {
    const h = harness((_, n) => n === 1 ? plan({ access: 'read', maxTurns: 1 }) : n < 4 ?
      { name: 'read', args: { path: 'data.csv' } } : '核查结束')
    writeFileSync(join(h.dir, 'data.csv'), 'R1,87')
    h.session.appendMessage({ role: 'user', content: '长明细'.repeat(3800) + '不可丢失' + '一二三'.repeat(3800), timestamp: 1 })
    await h.engine.prompt('只读：核查数据', [], { routing })
    expect(h.requests).toHaveLength(4)
    for (const r of h.requests.slice(2)) {
      expect(r.model).toBe(brain.model.id)
      expect(JSON.stringify(r)).toContain('不可丢失')
      expect(r.tools?.map(t => t.function.name)).toEqual(['read'])
    }
  })

  it('子模型用完限额后换主模型收尾，保留工具结果', async () => {
    const h = harness((_, n) => n === 1 ? plan({ maxTurns: 1 }) :
      n === 2 ? { name: 'read', args: { path: 'not-here.txt' } } : '已收尾')
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, brain.model.id])
    expect(JSON.stringify(h.requests[2])).toContain('not-here.txt')
  })

  it('重启换模型继续上次的读页时，仍能发现文件版本已经改变', async () => {
    const h = harness((_, n) => n === 1 ? { name: 'read', args: { path: 'notes', limit: 1 } } : '第一行已读')
    writeFileSync(join(h.dir, 'notes'), 'first\nbefore')
    await h.engine.prompt('读取开头')
    writeFileSync(join(h.dir, 'notes'), 'replaced\nafter-change')
    const requests: Request[] = []
    const reopened = new AgentEngine({
      session: SessionStore.open(h.session.filePath), binding: brain, cwd: h.dir, artifactDir: join(h.dir, 'logs'),
      fetchImpl: async (_, init) => {
        const number = requests.push(JSON.parse(String(init?.body)))
        return response(brain.model.id, number === 1 ? { name: 'read', args: { path: 'notes', offset: 2 } } : '已停止续读', number)
      },
    })
    await reopened.prompt('接着读')
    expect(JSON.stringify(requests[1])).toContain('文件已变化')
    expect(JSON.stringify(requests[1])).not.toContain('after-change')
  })

  it('长写入原文保留在当前任务和磁盘，后续请求只传已完成的文件记录', async () => {
    const body = '会话测试数据'.repeat(2500)
    const h = harness((_, n) => n === 1 ? { name: 'write', args: { path: 'report.md', content: body } } : '完成')
    await h.engine.prompt('写好报表')
    expect(JSON.stringify(h.requests[1])).toContain(body)
    await h.engine.prompt('报表写到哪里了')
    await h.engine.switchModel(brain)
    await h.engine.prompt('帮我确认报表路径')
    for (const request of h.requests.slice(2)) {
      const wire = JSON.stringify(request)
      expect(wire).toContain('report.md')
      expect(wire).not.toContain(body)
      expect(request.messages.filter(m => m.role === 'tool')).toHaveLength(0)
      expect(request.messages.some(m => 'tool_calls' in m)).toBe(false)
    }
    expect(readFileSync(join(h.dir, 'report.md'), 'utf8')).toBe(body)
    expect(readFileSync(h.session.filePath, 'utf8')).toContain(body)
  })

  it('同内容写入不记入本轮改动或压缩摘要，不能满足变更验收', async () => {
    const h = harness((_, n) => n === 1 ? plan({ verify: 'change' }) :
      n === 2 ? { name: 'write', args: { path: 'data', content: '已有内容' } } : '无变更')
    writeFileSync(join(h.dir, 'data'), '已有内容')
    await h.engine.prompt(task, [], { routing })
    expect(h.engine.currentWorkingMemory.modifiedFiles).toEqual([])
    expect(h.session.getTurnReceipt()?.pendingVerification).toBe('change')
    await h.engine.prompt('继续')
    expect(findCompactionCutPoint(h.session.getPathToLeaf(), 1)?.modifiedFiles).toEqual([])
  })

  it('长工具回执留在会话中，后续请求保留目标、最近要求和文件索引', async () => {
    const h = harness((_, n) => n === 1 ? plan() : '完成')
    h.session.appendMessage({ role: 'user', content: '保留导出接口', timestamp: 1 })
    h.session.appendMessage({
      role: 'assistant', vendor: 'other', model: 'old', protocol: 'openai-chat', usage: emptyUsage(),
      content: [{ type: 'toolCall', name: 'read', id: 'old-tool', arguments: { path: 'src/prices.ts' } }],
      stopReason: 'toolUse', timestamp: 2,
    })
    h.session.appendMessage({ role: 'toolResult', toolCallId: 'old-tool', toolName: 'read', isError: false,
      content: [{ type: 'text', text: 'A'.repeat(32_000) }], details: { path: 'src/prices.ts' }, timestamp: 3 })
    h.session.appendMessage({ role: 'user', content: '金额必须保留小数', timestamp: 4 })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests).toHaveLength(2)
    const sent = JSON.stringify(h.requests)
    expect(sent).not.toContain('A'.repeat(2000))
    expect(sent).toContain('src/prices.ts')
    expect(sent).toContain('金额必须保留小数')
    expect(sent).toContain('保留导出接口')
    expect(readFileSync(h.session.filePath, 'utf8')).toContain('A'.repeat(32_000))
  })
})

describe('请求证据与续接', () => {
  it('把规划和执行分别记账，恢复后不重复累计，不保留密钥', async () => {
    const h = harness((_, n) => n === 1 ? plan() : '已核查')
    await h.engine.prompt(task, [], { routing })
    const reopened = SessionStore.open(h.session.filePath)
    const receipt = reopened.getTurnReceipt()!
    expect(receipt.route?.modelId).toBe(worker.model.id)
    expect(receipt.calls.map(c => [c.kind, c.modelId, c.usage.totalTokens])).toEqual([
      ['architect_plan', brain.model.id, 40], ['assistant', worker.model.id, 40],
    ])
    expect(receipt.canContinue).toBe(false)
    await expect(h.engine.continueRun()).rejects.toThrow()
    expect(h.requests).toHaveLength(2)
    await h.engine.prompt('你好', [], { routing })
    expect(h.session.getTurnReceipt()?.calls.map(c => c.modelId)).toEqual([fast.model.id])
    expect(readFileSync(h.session.filePath, 'utf8')).not.toContain('dummy-test-value')
  })

  it.each(['manual', 'automatic'] as const)('%s 压缩仅在任务内发起时计入本轮，重启后仍可核对', async trigger => {
    const h = harness(() => '前一批通过')
    await h.engine.prompt('核对早期任务')
    h.session.appendMessage({ role: 'user', content: '核对下一批', timestamp: Date.now() })
    if (trigger === 'manual') h.session.appendRunEnd('aborted')
    const summary = await compactSessionClientPiDetailed({
      session: h.session, keepRecentTokens: 1, summarizerBinding: worker, trigger,
      fetchImpl: async () => response(worker.model.id, '完成早期任务，继续核对', 2),
    })
    expect(summary.entry?.summaryTokens).toBe(40)
    const reopened = SessionStore.open(h.session.filePath)
    const receipt = reopened.getTurnReceipt()!
    expect(receipt.calls.map(c => c.kind)).toEqual(trigger === 'automatic' ? ['compaction'] : [])
    expect(receipt.canContinue).toBe(true)
    if (trigger === 'manual') expect(receipt.stopReason).toBe('aborted')
  })

  it('预判复杂度只发任务片段，畸形分类仍然计入用量', async () => {
    const h = harness((_, n) => n === 1 ? 'not-json' : '已完成')
    h.session.appendMessage({ role: 'user', content: '不应给分类模型的原文', timestamp: 1 })
    await h.engine.prompt('检查该模块中不同地区的显示内容。'.repeat(42), [], { routing: { ...routing, mode: 'auto' } })
    expect(h.requests.map(r => r.model)).toEqual([fast.model.id, worker.model.id])
    expect(JSON.stringify(h.requests[0])).not.toContain('不应给分类模型的原文')
    expect(h.requests[0]?.messages.at(-1)?.content.length).toBeLessThanOrEqual(500)
    expect(h.requests[0]?.tools ?? []).toHaveLength(0)
    expect(h.session.getTurnReceipt()?.calls.map(c => c.kind)).toEqual(['dispatcher', 'assistant'])
  })

  it('稳定的任务前缀在多轮工具调用间保持一致', async () => {
    const h = harness((_, n) => n <= 2 ? { name: 'write', args: { path: 'data' + n, content: 'x' } } : '完成')
    await h.engine.prompt('写入两份内容')
    expect(new Set(h.requests.map(r => r.messages[0]?.content)).size).toBe(1)
    expect(new Set(h.requests.map(r => r.messages[1]?.content)).size).toBe(1)
    expect(h.engine.currentWorkingMemory.modifiedFiles).toEqual(['data1', 'data2'])
    expect(h.requests).toHaveLength(3)
  })

  it('主模型收到子模型真实写入后直接结束，写入同样内容不能冒充变更', async () => {
    const h = harness((_, n) => {
      if (n === 1 || n === 4) return plan({ verify: 'change' })
      if (n === 2 || n === 5) return { name: 'write', args: { path: 'report', content: 'value' } }
      return '已完成'
    })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, worker.model.id])
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.at(-1)?.model).toBe(brain.model.id)
    expect(h.session.getTurnReceipt()?.route?.phase).toBe('escalated')
    expect(h.session.getTurnReceipt()?.calls.map(c => c.kind)).toEqual(['architect_plan', 'assistant', 'worker', 'assistant'])
  })

  it.each([
    ['bun test', 0, false], ['bun test', 1, true], ['echo passed', 0, true], ['bun test || true', 0, true],
  ] as const)('验收看本轮工具结果和退出码 %s (%d)', async (command, exitCode, escalate) => {
    const bash: ToolDefinition = {
      name: 'bash', label: 'bash', description: 'run', parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: '通过' }], details: { command, exitCode }, isError: exitCode !== 0 }),
    }
    const h = harness((_, n) => n === 1 ? plan({ verify: 'test' }) : n === 2 ?
      { name: 'bash', args: { command } } : '通过', { tools: [bash] })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests).toHaveLength(escalate ? 4 : 3)
    expect(h.requests.at(-1)?.model).toBe(escalate ? brain.model.id : worker.model.id)
    expect(h.session.getTurnReceipt()?.pendingVerification).toBe(escalate ? 'test' : undefined)
  })

  it('拒绝审批或到达最大轮数都可在重启后继续，不能重发上次工具', async () => {
    for (const stop of ['aborted', 'length']) {
      const h = harness(() => ({ name: 'write', args: { path: 'report', content: 'value' } }),
        { maxTurns: 1, requestApproval: async () => stop === 'aborted' ? 'deny' : 'allow-once' })
      expect((await h.engine.prompt(task)).stopReason).toBe(stop)
      const session = SessionStore.open(h.session.filePath)
      expect(session.getTurnReceipt()).toMatchObject({ canContinue: true, stopReason: stop })
      const requests: Request[] = []
      const fresh = new AgentEngine({
        binding: brain, session, cwd: h.dir, artifactDir: h.dir,
        fetchImpl: async (_, init) => {
          requests.push(JSON.parse(String(init?.body)))
          return response(brain.model.id, '已核对', 2)
        },
      })
      await fresh.continueRun()
      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages.filter(m => m.role === 'tool')).toHaveLength(1)
      expect(requests[0]?.messages.at(-1)?.role).toBe('user')
      expect(session.latestTurn().filter(e => e.type === 'message' && e.message.role === 'user')).toHaveLength(1)
      expect(session.getTurnReceipt()?.canContinue).toBe(false)
    }
  })

  it('审批提供方永远不回应，停止也能让出会话', async () => {
    const entered = deferred<void>()
    const h = harness(() => ({ name: 'write', args: { path: 'late', content: 'no' } }),
      { requestApproval: () => { entered.resolve(); return new Promise(() => {}) } })
    const run = h.engine.prompt(task)
    await entered.promise
    h.engine.abort()
    expect((await run).stopReason).toBe('aborted')
    expect(h.engine.isRunning).toBe(false)
  }, 2000)

  it('中断恢复的只读委派不会扩大权限', async () => {
    const h = harness((_, n) => n === 1 ? plan({ access: 'read' }) :
      { name: 'read', args: { path: 'not-here' } }, { maxTurns: 1 })
    await h.engine.prompt(task, [], { routing })
    const session = SessionStore.open(h.session.filePath)
    const requests: Request[] = []
    const fresh = new AgentEngine({
      binding: worker, session, cwd: h.dir, artifactDir: h.dir,
      fetchImpl: async (_, init) => {
        const n = requests.push(JSON.parse(String(init?.body)))
        return response(worker.model.id, n === 1 ? { name: 'write', args: { path: 'bad', content: 'no' } } : '结束', 200 + n)
      },
    })
    await fresh.continueRun({ routing })
    expect(requests.map(r => r.tools?.map(t => t.function.name))).toEqual([['read'], ['read']])
    expect(() => readFileSync(join(h.dir, 'bad'))).toThrow()
  })

  it('强制退出只留下工具请求时，新模型看到配对的缺失回执，收不到旧模型思考与失败正文', async () => {
    const h = harness(() => '先检查进度')
    h.session.appendMessage({ role: 'user', content: task, timestamp: 1 })
    h.session.appendMessage({
      role: 'assistant', vendor: 'claude', model: 'claude-opus-4', protocol: 'anthropic-messages', timestamp: 2,
      stopReason: 'error', usage: emptyUsage(), content: [{ type: 'text', text: '作废的失败内容' }],
    })
    h.session.appendMessage({
      role: 'assistant', vendor: 'claude', model: 'claude-opus-4', protocol: 'anthropic-messages', timestamp: 3,
      stopReason: 'toolUse', usage: emptyUsage(), content: [
        { type: 'thinking', thinking: '仅限旧模型的内部数据' },
        { type: 'toolCall', id: 'started', name: 'write', arguments: { path: 'draft', content: 'value' } },
      ],
    })
    await h.engine.continueRun()
    const messages = h.requests[0]!.messages
    expect(messages.filter(m => m.role === 'tool')).toHaveLength(1)
    expect(JSON.stringify(messages)).not.toMatch(/仅限旧模型的内部数据|作废的失败内容/)
    expect(JSON.stringify(messages)).toMatch(/回执缺失|结果未知|No result provided|No result returned/i)
    expect(() => readFileSync(join(h.dir, 'draft'))).toThrow()
    expect(h.requests).toHaveLength(1)
  })

  it('新追问重新调度，不延用上一条任务的计划与只读权限', async () => {
    const h = harness((_, n) => {
      if (n === 1) return plan({ access: 'read' })
      if (n === 2) h.engine.queueFollowUp('重构第二个模块')
      if (n === 3) return '{"executor":"main"}'
      return '完成'
    })
    await h.engine.prompt(task, [], { routing })
    expect(h.requests.map(r => r.model)).toEqual([brain.model.id, worker.model.id, brain.model.id, brain.model.id])
    expect(h.requests[1]?.tools).toHaveLength(1)
    expect(h.requests.at(-1)?.tools).toHaveLength(4)
    expect(JSON.stringify(h.requests.at(-1))).not.toContain('<architect_plan>')
    expect(h.session.getTurnReceipt()?.calls.map(c => c.modelId)).toEqual([brain.model.id, brain.model.id])
  })

  it('插队指令属于同一个任务，重启后仍有原始目标、委派权限和用量', async () => {
    const h = harness((_, n) => {
      if (n === 1) return plan({ access: 'read' })
      h.engine.steer('只看第三节')
      return { name: 'read', args: { path: 'missing.md' } }
    }, { maxTurns: 1 })
    await h.engine.prompt(task, [], { routing })
    const session = SessionStore.open(h.session.filePath)
    expect(session.getTurnReceipt()?.calls.map(c => c.kind)).toEqual(['architect_plan', 'assistant'])
    const received: Request[] = []
    const fresh = new AgentEngine({
      binding: worker, session, cwd: h.dir, artifactDir: h.dir,
      fetchImpl: async (_, init) => {
        received.push(JSON.parse(String(init?.body)))
        return response(worker.model.id, '已检查', 3)
      },
    })
    await fresh.continueRun({ routing })
    expect(received[0]!.tools?.map(t => t.function.name)).toEqual(['read'])
    expect(JSON.stringify(received[0])).toContain(task)
    expect(JSON.stringify(received[0])).toContain('只看第三节')
  })

  it('处理图片工具、晚到的系统指令和丢失回执，多协议工具配对始终完整', () => {
    const source: CanonicalMessage[] = [
      { role: 'system', content: '原始规则', timestamp: 1 },
      { role: 'user', content: '分析图片', timestamp: 2 },
      { role: 'assistant', model: 'claude-opus-4', protocol: 'anthropic-messages', vendor: 'claude',
        usage: emptyUsage(), stopReason: 'toolUse', timestamp: 3, content: [
          { type: 'thinking', thinking: '不要跨模型复制' },
          { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'value.png' } },
          { type: 'toolCall', id: 't2', name: 'read', arguments: { path: 'value.ts' } },
        ] },
      { role: 'system', content: '最新约束', timestamp: 4 },
      { role: 'toolResult', toolName: 'read', toolCallId: 't1', isError: false, timestamp: 5,
        content: [{ type: 'image', data: 'never-forward', mimeType: 'image/png' }] },
    ]
    for (const protocol of ['anthropic-messages', 'openai-responses', 'deepseek-chat', 'openai-chat'] as const) {
      const projected = transformMessages(source, { targetModel: { ...worker.model, protocol }, targetProtocol: protocol })
      expect(validateCanonicalProtocolInvariants(projected, protocol)).toEqual([])
      expect(projected.filter(m => m.role === 'system')).toHaveLength(1)
      expect(projected[0]?.content).toContain('最新约束')
      expect(projected.filter(m => m.role === 'toolResult')).toHaveLength(2)
      expect(JSON.stringify(projected)).not.toContain('never-forward')
      expect(JSON.stringify(projected)).not.toContain('不要跨模型复制')
    }
  })

  it('压缩不切开最近的任务，重复摘要保留第一条目标与末尾约束并有上限', () => {
    const { session } = harness(() => 'ok')
    for (let n = 1; n <= 10; n++) {
      session.appendMessage({ role: 'user', content: '约束' + n, timestamp: n })
      session.appendMessage({ role: 'assistant', model: 'v', protocol: 'openai-chat', vendor: 'other',
        usage: emptyUsage(), stopReason: 'stop', content: [{ type: 'text', text: '核实'.repeat(500) }], timestamp: n })
    }
    const cut = findCompactionCutPoint(session.getPathToLeaf(), 30)!
    expect(cut.keptEntries[0]?.message).toMatchObject({ role: 'user', content: '约束10' })
    const previous = '首个目标' + '过往'.repeat(5000) + '需要核查'
    const bounded = buildDeterministicSummary(cut, previous)
    expect(bounded.length).toBeLessThanOrEqual(4800)
    expect(bounded).toContain('首个目标')
    expect(bounded).toContain('约束9')
    expect(buildDeterministicSummary(cut)).toContain('约束1')
    for (const max of [0, 8, 500, 1200, 5000]) {
      expect(serializeCompactionTranscript(cut, previous.slice(0, 250), max).length).toBeLessThanOrEqual(max)
    }
  })

  it('长上下文也不能重新启用正在冷却的连接', () => {
    const model = { ...worker.model, tokenId: 'offline' }
    const result = routeTurnLocal({
      ...routing, models: [...routing.models, model], mode: 'auto', draftText: '继续',
      currentModel: worker.model, currentThinking: 'off',
      history: [{ role: 'user', content: '测试'.repeat(15000), timestamp: 1 }],
      lastAssistantModel: { vendor: model.vendor, modelId: model.id, tokenId: 'offline' },
      unhealthyTokenIds: new Set(['offline']),
    })
    expect(result.decision.targetModel.tokenId).not.toBe('offline')
  })
})

describe('重复读取', () => {
  it('同一轮首次正文保持稳定，会话保留三份原始记录与全部调用号', async () => {
    const h = harness((_, n) => n <= 3 ? { name: 'read', args: { path: 'same.csv' } } : '对过了')
    const content = 'R92,76542,ok\n'.repeat(200)
    writeFileSync(join(h.dir, 'same.csv'), content)
    await h.engine.prompt('只读：核对三次')
    const tools = h.requests.at(-1)!.messages.filter(m => m.role === 'tool')
    expect(tools.map(t => (t as { tool_call_id?: string }).tool_call_id)).toEqual(['call_1', 'call_2', 'call_3'])
    expect(tools.map(t => t.content.includes('R92,76542,ok'))).toEqual([true, false, false])
    expect(tools[1]?.content).toContain('相同')
    const prefix = h.requests[1]!.messages
    expect(h.requests[3]!.messages.slice(0, prefix.length)).toEqual(prefix)
    const log = SessionStore.open(h.session.filePath).buildProjectedMessages().messages
    expect(log.filter(m => m.role === 'toolResult' && m.content[0]?.type === 'text' && m.content[0].text.includes('R92,76542,ok'))).toHaveLength(3)
  })

  it('连续读取相同短文件时，给出继续下一步的提示并保留短文本', async () => {
    const h = harness((_, n) => n < 3 ? { name: 'read', args: { path: 'same.csv' } } : '完成')
    writeFileSync(join(h.dir, 'same.csv'), 'Q11,55')
    await h.engine.prompt('核对数据')
    const tools = h.requests[2]!.messages.filter(m => m.role === 'tool')
    expect(tools.map(m => m.content.includes('Q11,55'))).toEqual([true, true])
    expect(tools[0]!.content).not.toContain('下一步')
    expect(tools[1]!.content).toContain('下一步')
    expect(readFileSync(h.session.filePath, 'utf8')).not.toContain('下一步')
  })

  it('不同偏移、错误、图片和小片段不能折叠', () => {
    const read: ToolResultMessage = { role: 'toolResult', toolName: 'read', isError: false,
      timestamp: 1, toolCallId: 'a', details: { path: 'a.txt' }, content: [{ type: 'text', text: 'x'.repeat(1100) }] }
    const nextTurn = projectRepeatedReads([read, { role: 'user', content: '再查一次', timestamp: 2 }, { ...read, toolCallId: 'b' }])
    expect(nextTurn[0]).toEqual(read)
    expect(nextTurn[2]).toEqual({ ...read, toolCallId: 'b' })
    for (const patch of [
      { details: { path: 'a.txt', offset: 2 } }, { details: { path: 'a.txt', byteOffset: 59 } }, { isError: true },
      { content: [{ type: 'text' as const, text: 'small' }] },
      { content: [...read.content, { type: 'image' as const, data: 'data', mimeType: 'image/png' }] },
    ]) {
      const pair = [read, { ...read, toolCallId: 'b', ...patch }]
      expect(projectRepeatedReads(pair)).toEqual(pair)
    }
  })

  it('保留不同版本和其他路径的同文，允许同版本之间读取其他文件', async () => {
    const h = harness((_, n) => {
      if (n > 5) return '结束'
      if (n === 2) writeFileSync(join(h.dir, 'b.txt'), 'Y'.repeat(1500))
      if (n === 3) writeFileSync(join(h.dir, 'b.txt'), 'X'.repeat(1500))
      return { name: 'read', args: { path: n === 4 ? 'a.txt' : 'b.txt' } }
    })
    for (const name of ['b.txt', 'a.txt']) writeFileSync(join(h.dir, name), 'X'.repeat(1500))
    await h.engine.prompt('只读：比较文件')
    const contents = h.requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => m.content)
    expect(contents.filter(c => c.includes('X'.repeat(1100)))).toHaveLength(3)
    expect(contents.filter(c => c.includes('Y'.repeat(1100)))).toHaveLength(1)
    expect(contents.map(c => c.includes('本次读取有变化'))).toEqual([false, true, true, false, false])
    expect(readFileSync(h.session.filePath, 'utf8')).not.toContain('本次读取有变化')
  })
})

describe('空响应恢复', () => {
  it('只有结束帧时补一次请求，已执行的工具不重放，所有用量入账', async () => {
    const h = harness((_, n) => n === 1 ? { name: 'write', args: { path: 'note.txt', content: 'ready' } } :
      n === 2 ? '' : '完成', { sleepImpl: async () => true })
    const result = await h.engine.prompt('新建 note.txt')
    expect(result.stopReason).toBe('stop')
    expect(h.requests).toHaveLength(3)
    expect(h.requests[2]).toEqual(h.requests[1])
    expect(h.session.getTurnReceipt()?.calls.map(c => c.kind)).toEqual(['assistant', 'retry', 'assistant'])
    expect(h.session.latestTurn().filter(e => e.type === 'message' && e.message.role === 'toolResult')).toHaveLength(1)
  })

  it.each([[0, 1], [1, 2], [5, 2]])('连续空白响应即使重试预算是 %i 也只发 %i 次', async (maxStreamRetries, calls) => {
    const h = harness(() => '  ', { sleepImpl: async () => true, maxStreamRetries })
    const result = await h.engine.prompt('你好')
    expect(result.stopReason).toBe('error')
    expect(h.requests).toHaveLength(calls)
    expect(h.events).toContainEqual({ type: 'error', message: expect.stringContaining('未返回内容') })
    expect(h.session.getTurnReceipt()).toMatchObject({ canContinue: true, stopReason: 'error' })
  })
})
