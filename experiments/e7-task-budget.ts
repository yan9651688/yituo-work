import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as current from '../packages/core/src'
import type { CanonicalMessage, ToolCallBlock } from '../packages/core/src'
import { budgetModels, count, tokenizer } from './lib/task-meter'
import { YituoSimGateway } from './lib/yituo-sim-gateway'

type Core = typeof current
type Case = 'greeting' | 'newTask' | 'longLog' | 'previousWrite'
type Meter = {
  bytes: number
  tokens: number
  calls: number
  models: string[]
  byCall: number[]
  replyTokens: number
}
const scenarios: Case[] = ['greeting', 'newTask', 'longLog', 'previousWrite']
const previous = process.env.YITUO_BASELINE_DIR
const baseline: Core | undefined = previous ? await import(resolve(previous, 'packages/core/src/index.ts')) : undefined
const sim = new YituoSimGateway()
const baseUrl = await sim.start()
const cwd = mkdtempSync(join(tmpdir(), 'work-budget-'))

const { brain, worker, fast, bindings } = budgetModels(baseUrl)
const objective = '金额显示保持整数'
const constraint = '不要修改导出名'
const task = '重构金额取整，改为四舍五入并补充测试'
const path = 'src/prices.mjs'
const original = 'export const price = x => Math.floor(x)\n'
const check = "import {price} from './src/prices.mjs'\nimport assert from 'node:assert/strict'\nassert.equal(price(1.6), 2)\n"
const plan = JSON.stringify({
  executor: 'worker', plan: '检查金额取整，保留接口，补回归测试并验证。',
  access: 'workspace', verify: 'test', maxTurns: 6,
})
const ops: ToolCallBlock[] = [
  { type: 'toolCall', id: 'read1', name: 'read', arguments: { path } },
  { type: 'toolCall', id: 'edit2', name: 'edit', arguments: { path, oldText: 'Math.floor', newText: 'Math.round' } },
  { type: 'toolCall', id: 'write3', name: 'write', arguments: { path: 'check.test.mjs', content: check } },
  { type: 'toolCall', id: 'test4', name: 'bash', arguments: { command: 'node --test check.test.mjs' } },
]
const timestamp = 1700000000000
const log = Array.from({ length: 400 }, (_, n) => 'PASS src/prices.mjs | price rounds case #' + n + ' (1ms)').join('\n')
const oldTurn: CanonicalMessage[] = [
  { role: 'user', content: objective, timestamp },
  { role: 'assistant', vendor: 'claude', protocol: 'anthropic-messages', model: brain.model.id, timestamp,
    usage: current.emptyUsage(), stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'existing', name: 'bash', arguments: { command: 'npm test' } }] },
  { role: 'toolResult', toolName: 'bash', toolCallId: 'existing', isError: false, timestamp,
    details: { exitCode: 0 }, content: [{ type: 'text', text: log }] },
  { role: 'assistant', vendor: 'claude', protocol: 'anthropic-messages', model: brain.model.id, timestamp,
    usage: current.emptyUsage(), stopReason: 'stop', content: [{ type: 'text', text: '现有测试通过。' }] },
  { role: 'user', content: constraint, timestamp },
  { role: 'assistant', vendor: 'claude', protocol: 'anthropic-messages', model: brain.model.id, timestamp,
    usage: current.emptyUsage(), stopReason: 'stop', content: [{ type: 'text', text: '已记下。' }] },
]

const savedFile = 'prices.log'
const written: CanonicalMessage[] = [
  oldTurn[0]!,
  { role: 'assistant', vendor: 'claude', protocol: 'anthropic-messages', model: brain.model.id, timestamp,
    usage: current.emptyUsage(), stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'export', name: 'write', arguments: { path: savedFile, content: log } }] },
  { role: 'toolResult', toolName: 'write', toolCallId: 'export', isError: false, timestamp,
    details: { path: savedFile, created: true }, content: [{ type: 'text', text: '已写入 ' + savedFile }] },
  ...oldTurn.slice(3),
]

async function measure(core: Core, scenario: Case): Promise<Meter> {
  const recall = scenario === 'previousWrite'
  const short = scenario === 'greeting' || recall
  const text = recall ? '上一份日志保存在哪里？' : short ? '你好' : task
  const history = recall ? written : scenario === 'longLog' ? oldTurn : []
  const routing = {
    mode: recall ? 'manual' as const : 'brain-collab' as const, models: bindings.map(b => b.model),
    tokensPool: bindings.map(b => b.token), catalog: core.createFallbackPricingCatalog(),
  }
  sim.clearState()
  const requests: string[] = []
  const models: string[] = []
  const replies: string[] = []
  sim.setPlanner(({ model, body }) => {
    const index = requests.length
    models.push(model)
    requests.push(JSON.stringify(body))
    const call = ops[index - 1]
    const reply = short ? { text: recall ? savedFile : '你好！' } : index === 0 ? { text: plan } :
      call ? { thinking: '核对文件和结果', toolCalls: [call] } : { text: '已修复，测试通过。' }
    replies.push(JSON.stringify(reply))
    return reply
  })
  for (const file of ['session.jsonl', 'check.test.mjs']) rmSync(join(cwd, file), { force: true })
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, path), original)
  if (recall) writeFileSync(join(cwd, savedFile), log)
  const session = core.SessionStore.create(join(cwd, 'session.jsonl'), cwd)
  for (const msg of history) session.appendMessage(structuredClone(msg))
  if (history.length) session.appendWorkingMemory({ ...core.createEmptyWorkingMemory(objective), decisions: [constraint] })
  const legacy = core === baseline ? core.routeTurnLocal({
    ...routing, draftText: text, history, currentModel: worker.model, currentThinking: worker.thinkingLevel,
  }).decision : undefined
  const engine = new core.AgentEngine({
    cwd, session, artifactDir: join(cwd, 'artifacts'), approvalMode: 'auto-all', maxStreamRetries: 0,
    binding: legacy ? { ...bindings.find(b => b.model.id === legacy.targetModel.id)!, thinkingLevel: legacy.targetThinking } : worker,
  })
  const options = legacy ? {
    routeDecision: legacy, architectBinding: brain, escalationBinding: brain, routing: undefined,
  } : { routing }
  const result = await engine.prompt(text, [], options)
  assert.deepEqual(sim.auditLog.map(r => r.httpStatus), Array(short ? 1 : 6).fill(200),
    JSON.stringify(sim.auditLog.map(r => [r.model, r.httpStatus, r.error])))
  assert.equal(result.stopReason, 'stop')
  assert.deepEqual(models, recall ? [worker.model.id] : short ? [fast.model.id] : [brain.model.id, ...Array(5).fill(worker.model.id)])
  for (const body of requests) {
    assert.ok(body.includes(text), 'Missing task')
    if (history.length) assert.ok(body.includes(objective) && body.includes(constraint), 'Lost context')
  }
  if (recall) {
    assert.ok(requests[0]!.includes(savedFile))
    assert.equal(readFileSync(join(cwd, savedFile), 'utf8'), log)
    assert.ok(readFileSync(session.filePath, 'utf8').includes(JSON.stringify(log)))
  }
  const messages = session.buildProjectedMessages().messages.slice(history.length)
  const tools = messages.filter(m => m.role === 'toolResult')
  assert.deepEqual(tools.map(m => [m.toolName, m.isError]), short ? [] : ops.map(op => [op.name, false]))
  if (!short) {
    assert.equal(tools.at(-1)?.details?.exitCode, 0)
    assert.equal(readFileSync(join(cwd, path), 'utf8'), original.replace('Math.floor', 'Math.round'))
    assert.equal(readFileSync(join(cwd, 'check.test.mjs'), 'utf8'), check)
    assert.ok(requests.at(-1)!.includes('check.test.mjs'))
    const commandResult = tools.at(-1)?.content.find(block => block.type === 'text')?.text
    assert.ok(commandResult && requests.at(-1)!.includes(JSON.stringify(commandResult).slice(1, -1)), 'Missing test output')
  }
  const byCall = requests.map(count)
  return {
    calls: requests.length, models, byCall, replyTokens: replies.reduce((sum, reply) => sum + count(reply), 0),
    tokens: byCall.reduce((a, b) => a + b, 0),
    bytes: requests.reduce((a, b) => a + Buffer.byteLength(b), 0),
  }
}

function summarize(runs: Meter[]) {
  const values = (field: 'tokens' | 'bytes') => {
    const data = runs.map(r => r[field]).sort((a, b) => a - b)
    return { min: data[0]!, median: data[Math.floor(data.length / 2)]!, max: data.at(-1)! }
  }
  return { tokens: values('tokens'), bytes: values('bytes'), calls: runs[0]!.calls, runs }
}

try {
  const cases: Record<string, unknown> = {}
  for (const name of scenarios) {
    const before: Meter[] = []
    const after: Meter[] = []
    for (let i = 0; i <= 5; i++) {
      for (const core of i % 2 ? [baseline, current] : [current, baseline]) {
        if (!core) continue
        const meter = await measure(core, name)
        if (i > 0) (core === baseline ? before : after).push(meter)
      }
    }
    assert.equal(new Set([...before, ...after].map(meter => meter.replyTokens)).size, 1, 'Inconsistent fixture replies')
    cases[name] = { before: baseline && summarize(before), after: summarize(after) }
  }
  process.stdout.write(JSON.stringify({ counter: tokenizer ? 'external' : 'rough estimate', logBytes: Buffer.byteLength(log), cases }, null, 2) + '\n')
} finally {
  await sim.stop()
  rmSync(cwd, { recursive: true, force: true })
}
