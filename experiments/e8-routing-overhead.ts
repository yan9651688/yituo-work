import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentEngine, SessionStore, compactSessionClientPiDetailed, createFallbackPricingCatalog, emptyUsage,
} from '../packages/core/src'
import { budgetModels, count, tokenizer } from './lib/task-meter'
import { YituoSimGateway, type SimulatedTurnPlan } from './lib/yituo-sim-gateway'

const gateway = new YituoSimGateway()
const { brain, worker, fast, bindings } = budgetModels(await gateway.start())
const catalogue = createFallbackPricingCatalog()
const cwd = mkdtempSync(join(tmpdir(), 'work-routes-'))
const task = '重构后核查金额取整测试是否通过'
const plan = { text: JSON.stringify({
  executor: 'worker', access: 'workspace', verify: 'test', maxTurns: 4, plan: '运行取整测试，核对结果。',
}) }
const check = {
  thinking: '执行测试',
  toolCalls: [{ name: 'bash', id: 'check', arguments: { command: 'node --test check.test.mjs' } }],
}
const done = { text: '测试通过。' }
const objective = '金额显示保留两位小数'
const summary = { text: '原目标为' + objective + '。已核对明细，下一步检查总计。' }
const cases = ['greeting', 'regular', 'unclear', 'manualTest', 'delegated', 'recheck', 'fullHistory', 'compact'] as const
type Scenario = typeof cases[number]
type Row = { model: string; input: number; reply: number; phase: string }

function seed(session: SessionStore) {
  for (let i = 0; i < 32; i++) {
    session.appendMessage({ role: 'user', timestamp: i * 2, content: (i ? '继续核对' : objective) + '，第 ' + (i + 1) + ' 页' })
    session.appendMessage({
      role: 'assistant', timestamp: i * 2 + 1, vendor: 'deepseek', protocol: 'deepseek-chat',
      model: worker.model.id, stopReason: 'stop', usage: emptyUsage(),
      content: [{ type: 'text', text: '核对结果。' + Array.from({ length: 12 }, (_, n) =>
        '明细 ' + (i * 12 + n + 1) + ' 金额为 ' + (i + n) + '.00 元。').join('') }],
    })
  }
}

async function run(name: Scenario) {
  const collaborative = name === 'delegated' || name === 'recheck'
  const long = name === 'fullHistory' || name === 'compact'
  const mode = collaborative ? 'brain-collab' : name === 'manualTest' || long ? 'manual' : 'auto'
  const routing = {
    mode, catalog: catalogue, models: bindings.map(b => b.model), tokensPool: bindings.map(b => b.token),
  } as const
  const query = name === 'greeting' ? '你好' : name === 'regular' ? '检查金额取整规则' : name === 'unclear'
    ? '帮我把日报浓缩成一句话。' + '本次已核对金额和订单，待补齐余下的数据。'.repeat(9)
    : long ? '接下来要检查什么？' : task
  const script: Array<[string, SimulatedTurnPlan]> = []
  if (name === 'compact') script.push([worker.model.id, summary])
  if (name === 'unclear') script.push([fast.model.id, { text: '{"complexity":1}' }])
  if (collaborative) script.push([brain.model.id, plan])
  if (name === 'recheck') script.push([worker.model.id, done], [brain.model.id, done])
  if (collaborative || name === 'manualTest') {
    const executor = name === 'recheck' ? brain : worker
    script.push([executor.model.id, check], [executor.model.id, done])
  } else {
    script.push([name === 'regular' || long ? worker.model.id : fast.model.id,
      { text: long ? '下一步检查总计。' : '收到。' }])
  }
  const session = SessionStore.create(join(cwd, name + '.jsonl'), cwd)
  const engine = new AgentEngine({
    cwd, session, artifactDir: join(cwd, 'artifacts'), approvalMode: 'auto-all', maxStreamRetries: 0, binding: worker,
  })
  if (long) seed(session)
  const rows: Row[] = []
  let phase = 'prompt'
  let last = ''
  gateway.clearState()
  gateway.setPlanner(({ model, body }) => {
    const reply = script[rows.length]?.[1] ?? { text: 'unexpected' }
    last = JSON.stringify(body)
    rows.push({ phase, model, input: count(last), reply: count(JSON.stringify(reply)) })
    return reply
  })
  if (name === 'compact') {
    phase = 'summary'
    const result = await compactSessionClientPiDetailed({ session, summarizerBinding: worker, keepRecentTokens: 12_000 })
    assert.equal(result.status, 'compacted')
    assert.equal(result.summarySource, 'llm')
    assert.ok(last.includes(objective))
    phase = 'prompt'
  }
  await engine.prompt(query, [], { routing })
  if (name === 'recheck') {
    assert.equal(session.getTurnReceipt()?.pendingVerification, 'test')
    assert.equal(rows.length, 3)
    phase = 'continue'
    await engine.continueRun({ routing })
  }
  assert.deepEqual(rows.map(r => r.model), script.map(([model]) => model), name + ': ' + JSON.stringify(rows))
  assert.deepEqual(gateway.auditLog.map(r => r.httpStatus), script.map(() => 200))
  const receipt = session.getTurnReceipt()
  assert.equal(receipt?.stopReason, 'stop')
  assert.equal(receipt?.canContinue, false)
  assert.deepEqual(receipt.calls.map(r => r.modelId), rows.filter(r => r.phase !== 'summary').map(r => r.model))
  assert.equal(receipt?.pendingVerification, undefined)
  assert.ok(last.includes(query))
  if (long) assert.ok(last.includes(objective) && last.includes('明细 384'))
  if (collaborative || name === 'manualTest') {
    const tools = session.buildProjectedMessages().messages.filter(m => m.role === 'toolResult')
    assert.deepEqual(tools.map(t => [t.toolName, t.details?.exitCode]), [['bash', 0]])
    assert.ok(last.includes('check.test.mjs'))
  }
  return {
    calls: rows.length, input: rows.reduce((sum, r) => sum + r.input, 0),
    reply: rows.reduce((sum, r) => sum + r.reply, 0), rows,
  }
}

try {
  writeFileSync(join(cwd, 'check.test.mjs'), "import assert from 'node:assert/strict'\nassert.equal(Math.round(1.6), 2)\n")
  const results: Record<string, unknown> = {}
  for (const name of cases) {
    await run(name)
    const runs = []
    for (let n = 0; n < 5; n++) runs.push(await run(name))
    runs.sort((a, b) => a.input - b.input)
    results[name] = { median: runs[2], min: runs[0]!.input, max: runs[4]!.input, runs }
  }
  process.stdout.write(JSON.stringify({ counter: tokenizer ? 'external' : 'rough estimate', results }, null, 2) + '\n')
} finally {
  await gateway.stop()
  rmSync(cwd, { recursive: true, force: true })
}
