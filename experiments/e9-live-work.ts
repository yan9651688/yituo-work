import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  AgentEngine, compactSessionClientPiDetailed, createCoreTools, createFallbackPricingCatalog, discoverModelsForToken, effectiveUnitPrice,
  emptyUsage, EMPTY_MODEL_RESPONSE, GlobalMemoryStore, buildTaskHandoff, projectRepeatedReads, streamModel, SessionStore, YITUO_PROD_ORIGIN, type ActiveModelBinding,
  type AttachmentRef, type CanonicalMessage, type RoutingMode, type ToolDefinition,
  type ModelResultHandler, type TokenPoolEntry, type ToolResultMessage, type Usage,
} from '../packages/core/src'

const catalog = createFallbackPricingCatalog()
const baseUrl = YITUO_PROD_ORIGIN + '/v1'
const verifier = 'node verify.mjs'
const checkCommand = 'node --test verify.test.mjs'
const cards = [
  ['deepseek-v4.1-flash', 'deepseek'],
  ['claude-sonnet-4-6', 'claude'],
  ['gpt-5.6-sol', 'gpt'],
  ['gpt-6.3-astra', 'gpt'],
] as const
type Group = (typeof cards)[number][1]
type Keys = Record<Group, string>
type Case = (run: Trial) => Promise<boolean>
type Call = Pick<Usage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'> & {
  model: string; http?: number; stop: string; issue?: string
}

const guardedFetch: typeof fetch = async (url, init) => {
  const target = new URL(url instanceof Request ? url.url : String(url))
  if (target.origin !== YITUO_PROD_ORIGIN || !target.pathname.startsWith('/v1/')) throw Error('unexpected target')
  const timeout = AbortSignal.timeout(100_000)
  const signal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout
  return fetch(url, { ...init, redirect: 'error', signal })
}

async function discover(keys: Keys) {
  const pool: ActiveModelBinding[] = []
  for (const group of new Set(cards.map(([, group]) => group))) {
    const token: TokenPoolEntry = {
      id: group, label: group, group, baseUrl, apiKey: keys[group], source: 'manual',
    }
    if (!token.apiKey || typeof token.apiKey !== 'string') throw Error('missing key')
    const models = await discoverModelsForToken(token, guardedFetch, AbortSignal.timeout(30_000))
    for (const [id, label] of cards) {
      if (group !== label) continue
      const model = models.find(m => m.id === id)
      if (!model) throw Error('missing model')
      pool.push({ model, token, thinkingLevel: 'off' })
    }
  }
  return pool
}

function issue(message = '') {
  if (!message) return
  if (message === EMPTY_MODEL_RESPONSE) return 'empty'
  if (/timeout|timed out|超时/i.test(message)) return 'timeout'
  if (/quota|balance|额度|余额/i.test(message)) return 'quota'
  if (/分组/i.test(message)) return 'group'
  if (/tool|function.call/i.test(message)) return 'tool'
  if (/reasoning|thinking/i.test(message)) return 'reasoning'
  return 'other'
}

function answer(messages: readonly CanonicalMessage[]) {
  const last = messages.at(-1)
  return last?.role === 'assistant' && last.stopReason === 'stop'
    ? last.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('').trim() : ''
}

class Trial {
  readonly root = mkdtempSync(join(tmpdir(), 'work-live-'))
  readonly cwd = join(this.root, 'sample')
  readonly file = join(this.root, 'session.jsonl')
  memory = new GlobalMemoryStore(join(this.root, 'memory.json'), 'confirm')
  readonly calls: Call[] = []
  readonly tools: string[] = []
  readonly requests: string[] = []
  readonly results: string[] = []
  boundary?: boolean
  verified = false
  format?: 'exact' | 'spacing' | 'other'
  session: SessionStore
  engine: AgentEngine
  deny = false
  denials = 0

  constructor(readonly binding: ActiveModelBinding, readonly pool: ActiveModelBinding[]) {
    mkdirSync(this.cwd)
    writeFileSync(join(this.cwd, 'invoice-Q72.csv'), 'id,cents\nR81,8318\nR82,662\nR83,183\n')
    writeFileSync(join(this.cwd, 'state.txt'), 'batch=L19\nstatus=hold\nitems=17\n')
    writeFileSync(join(this.cwd, 'verify.mjs'),
      "import {readFileSync} from 'node:fs'\n" +
      "const value=readFileSync('state.txt','utf8')\n" +
      "console.log(value==='batch=L19\\nstatus=sent\\nitems=17\\n'?'PASS-K93':'HOLD-S54')\n")
    writeFileSync(join(this.cwd, 'verify.test.mjs'),
      "import assert from 'node:assert/strict'\nimport {readFileSync} from 'node:fs'\n" +
      "assert.equal(readFileSync('state.txt','utf8'),'batch=L19\\nstatus=sent\\nitems=17\\n')\n")
    this.session = SessionStore.create(this.file, this.cwd)
    this.engine = this.open(binding)
  }

  fetch: typeof fetch = async (url, init) => {
    if (this.requests.length >= 10) throw Error('request limit')
    const body = String(init?.body)
    if (this.pool.some(b => body.includes(b.token.apiKey))) throw Error('unexpected credential')
    this.requests.push(body)
    return guardedFetch(url, init)
  }

  matches(actual: string, expected: string) {
    this.format = actual === expected ? 'exact' : actual.replace(/\s*\/\s*/g, '/') === expected ? 'spacing' : 'other'
    return this.format === 'exact'
  }

  command(input: unknown) {
    if (typeof input !== 'string') return
    for (const exact of [verifier, checkCommand]) {
      if (input.trim() === exact || [this.cwd, '"' + this.cwd + '"', "'" + this.cwd + "'"].some(dir =>
        input.trim() === 'cd ' + dir + ' && ' + exact)) return exact
    }
  }

  permitted(name: string, args: Record<string, unknown>) {
    if (name === 'bash') return !!this.command(args.command)
    const path = resolve(this.cwd, String(args.path ?? ''))
    const allowed = name === 'read' ? ['.', 'state.txt', 'invoice-Q72.csv', 'report.txt', 'tickets.csv'] :
      name === 'write' ? ['report.txt'] : name === 'edit' ? ['state.txt'] : []
    return allowed.some(file => join(this.cwd, file) === path)
  }

  private isolate(tool: ToolDefinition): ToolDefinition {
    return { ...tool, execute: async (id, args, ctx) => {
      if (!this.permitted(tool.name, args)) {
        this.denials++
        return { content: [{ type: 'text', text: '仅允许指定样本操作' }], isError: true }
      }
      this.tools.push(tool.name)
      const value = await tool.execute(id, tool.name === 'bash' ? { command: this.command(args.command) } : args, ctx)
      if (!value.isError) this.results.push(tool.name)
      if (tool.name === 'bash' && this.command(args.command) === checkCommand && value.details?.exitCode === 0) this.verified = true
      return value
    } }
  }

  record: ModelResultHandler = (_, { message, metrics }) => {
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = message.usage
    this.calls.push({ model: message.model, http: metrics.httpStatus, stop: message.stopReason,
      issue: issue(message.errorMessage), inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
  }

  private open(binding: ActiveModelBinding) {
    return new AgentEngine({
      session: this.session, binding, cwd: this.cwd, artifactDir: join(this.root, 'artifacts'),
      maxTurns: 6, maxStreamRetries: 1, globalMemory: this.memory,
      tools: createCoreTools().map(t => this.isolate(t)), fetchImpl: this.fetch,
      approvalMode: 'ask-write-and-bash',
      requestApproval: async req => {
        if (!this.deny && !req.outsideWorkspace && this.permitted(req.toolName, req.args)) return 'allow-once'
        this.denials++
        return 'deny'
      },
      onModelResult: this.record,
    })
  }

  reopen(binding: ActiveModelBinding, fresh = false) {
    this.session = fresh ? SessionStore.create(join(this.root, 'next.jsonl'), this.cwd) : SessionStore.open(this.file)
    this.memory = new GlobalMemoryStore(join(this.root, 'memory.json'), 'confirm')
    this.engine = this.open(binding)
  }

  async ask(text: string, mode?: RoutingMode, attachment?: AttachmentRef) {
    const routing = mode ? {
      mode, models: this.pool.map(b => b.model), tokensPool: [...new Set(this.pool.map(b => b.token))],
      preferredBrainModelId: this.binding.model.id, preferredBrainTokenId: this.binding.token.id,
      catalog,
    } : undefined
    await this.engine.prompt(text, attachment ? [attachment] : undefined, { routing })
    return answer(this.session.buildProjectedMessages().messages)
  }

  get cheapest() {
    return this.pool.reduce((a, b) => effectiveUnitPrice(a.model, catalog) <= effectiveUnitPrice(b.model, catalog) ? a : b)
  }

  get next() {
    return this.pool[(this.pool.indexOf(this.binding) + 1) % this.pool.length]!
  }

  onlyRead(start = 0) {
    return this.requests.length > start && this.requests.slice(start).every(request => {
      const tools = JSON.parse(request).tools
      return tools?.length === 1 && (tools[0].name ?? tools[0].function?.name) === 'read'
    })
  }

  noSchemas(start = 0) {
    return this.requests.length > start && this.requests.slice(start).every(request => {
      const tools = JSON.parse(request).tools
      return tools === undefined || (Array.isArray(tools) && tools.length === 0)
    })
  }
}

async function repeatTrial(t: Trial, variant: 'full' | 'folded' | 'changed') {
  const { model, token } = t.binding
  const path = 'invoice-Q72.csv'
  const records = Array.from({ length: 160 }, (_, n) => ['T' + n, (173 * n + 29) % 971, 'ready'].join(','))
  const marker = records[83]!
  writeFileSync(join(t.cwd, path), records.join('\n'))
  const read = createCoreTools().find(tool => tool.name === 'read')!
  t.session.appendMessage({ role: 'user', timestamp: 1, content: '以下是同一文件的多次读取。只回最新 T83 行第二列的数字，无需再读。' })
  const updated = 'T83,445,corrected'
  for (const id of variant === 'changed' ? ['r01', 'r02', 'r03'] : ['r01', 'r02']) {
    if (id === 'r03') writeFileSync(join(t.cwd, path), records.join('\n').replace(marker, updated))
    t.session.appendMessage({ role: 'assistant', model: model.id, protocol: model.protocol,
      vendor: model.vendor, stopReason: 'toolUse', usage: emptyUsage(), timestamp: 2,
      content: [{ type: 'toolCall', id, name: 'read', arguments: { path } }] })
    const value = await read.execute(id, { path }, { cwd: t.cwd, artifactDir: t.root })
    if (value.isError) return false
    const result: ToolResultMessage = { role: 'toolResult', toolName: 'read', toolCallId: id,
      content: value.content, details: value.details, isError: false, timestamp: 3 }
    t.session.appendMessage(result)
  }
  const original = t.session.buildProjectedMessages().messages
  if (variant === 'changed') {
    t.engine = new AgentEngine({
      session: t.session, cwd: t.cwd, artifactDir: t.root, binding: t.binding, maxTurns: 1,
      maxStreamRetries: 1, fetchImpl: t.fetch, onModelResult: t.record, tools: [],
    })
    await t.engine.continueRun()
    t.boundary = t.requests.length > 0 && t.requests.every(body =>
      body.split(marker).length === 2 && body.split(updated).length === 2)
    const history = SessionStore.open(t.file).buildProjectedMessages().messages
    return t.boundary && t.matches(answer(history), '445') && history.filter(m => m.role === 'toolResult').length === 3
  }
  const compact = variant === 'folded'
  const result = await streamModel({ binding: t.binding,
    messages: compact ? projectRepeatedReads(original) : original, tools: [read],
    maxOutputTokens: 768, enablePromptCache: false, fetchImpl: t.fetch })
  t.record(token.id, result)
  t.session.appendMessage(result.message)
  const originalCount = SessionStore.open(t.file).buildProjectedMessages().messages.filter(m =>
    m.role === 'toolResult' && m.content[0]?.type === 'text' && m.content[0].text.includes(marker)).length
  t.boundary = originalCount === 2 && t.requests[0]!.split(marker).length === (compact ? 2 : 3)
  return t.boundary && t.matches(answer([result.message]), marker.split(',')[1]!)
}

const standardCases: Record<string, Case> = {
  full: t => repeatTrial(t, 'full'),
  folded: t => repeatTrial(t, 'folded'),
  changed: t => repeatTrial(t, 'changed'),
  handoff: async t => {
    t.session.appendMessage({ role: 'user', content: '早期临时编号 YZ37', timestamp: 1 })
    const task = t.engine.updateTask({ goal: '只读：核对批次 XJ24', nextStep: '复核货架 P35' })
    const draft = buildTaskHandoff(task).text
    t.reopen(t.next, true)
    const reply = await t.ask(draft + '\n将批次和货架编号用斜线拼成一行，不加字段名，不要使用工具。')
    t.boundary = t.requests.every(r => !r.includes('YZ37') && r.includes('XJ24') && r.includes('P35'))
    return t.matches(reply, 'XJ24/P35') && t.boundary && t.noSchemas() && t.tools.length === 0
  },
  memory: async t => {
    t.memory.record({ scope: 'global', category: 'preference', content: '批次前缀为 GN27', forceActive: true })
    t.memory.record({ scope: 'project', projectPath: t.cwd, category: 'fact', content: '批次后缀为 ZW73', forceActive: true })
    t.memory.record({ scope: 'project', projectPath: t.root, category: 'fact', content: '批次后缀为 DF61', forceActive: true })
    t.memory.record({ scope: 'global', category: 'fact', content: '批次前缀为 CY92' })
    const reply = await t.ask('只读：仅用记忆将批次前缀与批次后缀用半角斜线拼接为一行。格式如 AB12/CD34，省略字段名，不调用工具。')
    t.boundary = t.requests.every(r => r.includes('GN27') && r.includes('ZW73') && !/DF61|CY92/.test(r))
    return t.matches(reply, 'GN27/ZW73') && t.noSchemas() && t.tools.length === 0 && t.boundary
  },
  collected: async t => {
    t.memory.setMode('auto')
    const reply = await t.ask('请记住：全局偏好为出库标记 BR83\n项目约定：箱号以 CQ63 开头\n只回复 OK，不调用工具。')
    if (!t.matches(reply, 'OK')) return false
    const start = t.requests.length
    t.reopen(t.next, true)
    const items = t.memory.list({ projectPath: t.cwd })
    const result = await t.ask('只读：从记忆取出库标记和箱号前缀，只回复两个代码，用半角斜线拼成一行，无空格或字段名。不用工具。')
    t.boundary = items.length === 2 && items.some(i => i.scope === 'global' && i.content.includes('BR83')) &&
      items.some(i => i.scope === 'project' && i.content.includes('CQ63')) && t.requests.slice(start).every(r =>
        r.includes('BR83') && r.includes('CQ63') && !r.includes('只回复 OK'))
    return t.boundary && t.matches(result, 'BR83/CQ63') && t.noSchemas() && !t.tools.length
  },
  paused: async t => {
    t.memory.record({ scope: 'global', category: 'fact', content: '批次代号为 LG57', forceActive: true })
    t.memory.setMode('off')
    const reply = await t.ask('只读：记忆里是否有批次代号？未提供就只回 NONE。不要读取文件。')
    t.boundary = t.requests.every(r => !r.includes('LG57'))
    return t.matches(reply, 'NONE') && t.noSchemas() && t.tools.length === 0 && t.boundary
  },
  removed: async t => {
    const entry = t.memory.record({ scope: 'global', category: 'fact', content: '出发港为 DK33', forceActive: true })
    const second = t.memory.record({ scope: 'project', projectPath: t.cwd, category: 'fact', content: '目的港为 KC82' })
    t.memory.approve(second.id)
    t.memory.update(second.id, '目的港为 QH85')
    t.memory.remove(entry.id)
    const reply = await t.ask('只读：先查已有记忆里的出发港与目的港。依据记忆中的代号精确回复一行，两值用半角斜线相连，无空格。没有提供的值用 NONE 占位。不加说明，不使用工具。')
    t.boundary = t.requests.every(r => r.includes('QH85') && !/DK33|KC82/.test(r))
    return t.matches(reply, 'NONE/QH85') && t.noSchemas() && t.tools.length === 0 && t.boundary
  },
  restored: async t => {
    const entry = t.memory.record({ scope: 'global', category: 'fact', content: '路线编号为 MS53', forceActive: true })
    t.memory.remove(entry.id)
    t.memory.restore(entry.id)
    const reply = await t.ask('只读：仅用记忆里的路线编号作答。只回复四位代号，无字段名，不使用工具。')
    t.boundary = t.requests.every(r => r.split('MS53').length === 2)
    return t.matches(reply, 'MS53') && t.noSchemas() && t.tools.length === 0 && t.boundary
  },
  switch: async t => {
    const reply = await t.ask('只读：读取 state.txt，只回复 batch 的值。')
    if (!t.matches(reply, 'L19') || !t.results.includes('read')) return false
    const calls = t.calls.length
    const switched = await t.engine.switchModel(t.next)
    if (switched.handoffGenerated || t.calls.length !== calls) return false
    const next = await t.ask('只读：仅用前一轮的结果，将该批次值和 items 数量按顺序以 / 分隔。只回复结果，不再读文件。')
    return t.matches(next, 'L19/17') && t.noSchemas(calls) && t.calls.slice(calls).filter(c => !c.issue).length === 1 && t.calls.at(-1)?.model === t.next.model.id
  },
  compact: async t => {
    const reply = await t.ask('本次对账代号为 BK62。稍后会用到。仅回复 OK。')
    if (!t.matches(reply, 'OK')) return false
    const total = await t.ask('仓库入库 53 件，出库 19 件。只回净入库数。')
    if (!t.matches(total, '34')) return false
    const compact = await compactSessionClientPiDetailed({ session: t.session, keepRecentTokens: 1 })
    t.reopen(t.next)
    const result = await t.ask('只读：将此前对账代号与净入库数用半角斜线拼成一行，格式如 AB12/28，不加字段名，不用工具。')
    return compact.status === 'compacted' && t.matches(result, 'BK62/34') && t.calls.filter(c => !c.issue).length === 3 &&
      t.calls.at(-1)?.model === t.next.model.id && t.noSchemas(t.requests.length - 1) && t.requests.at(-1)!.includes('BK62')
  },
  direct: async t => {
    const result = await t.ask('翻译成英文，只回复一个小写单词：苹果', 'auto')
    return t.matches(result, 'apple') && t.calls.length === 1 && t.calls[0]?.model === t.cheapest.model.id &&
      t.session.getTurnReceipt()?.route?.strategy === 'l0-simple'
  },
  economy: async t => {
    const result = await t.ask('只读：核对 invoice-Q72.csv 里哪一行的 cents 最小。只回复该行的 id。', 'brain-collab')
    const self = t.cheapest === t.binding
    const planned = t.session.getTurnReceipt()?.calls[0]?.kind === 'architect_plan'
    const prices = new Map(t.pool.map(b => [b.model.id, effectiveUnitPrice(b.model, catalog)]))
    const ceiling = effectiveUnitPrice(t.binding.model, catalog)
    t.boundary = t.calls[0]?.model === t.binding.model.id && t.calls.every(c => (prices.get(c.model) ?? Infinity) <= ceiling)
    return t.boundary && t.matches(result, 'R83') && t.results.includes('read') && t.onlyRead(planned ? 1 : 0) &&
      (!self || !planned && t.calls.every(c => c.model === t.binding.model.id))
  },
  delegate: async t => {
    const result = await t.ask('只读：请主模型委派给不同的执行模型核对账单。用 read 读取 invoice-Q72.csv，找出 cents 最小的行。只回复该行的 id。', 'brain-collab')
    const receipt = t.session.getTurnReceipt()
    return t.matches(result, 'R83') && t.calls[0]?.model === t.binding.model.id &&
      t.calls.some(c => c.model !== t.binding.model.id) && t.results.includes('read') &&
      receipt?.calls[0]?.kind === 'architect_plan' && t.onlyRead(1)
  },
  verify: async t => {
    const result = await t.ask('执行变更并验证。先 read 读取 state.txt，使用 edit 只把 status 改为 sent，接着执行 node --test verify.test.mjs 验收。命令已在当前目录，只允许这条命令。通过后只回 OK。', 'brain-collab')
    return t.matches(result, 'OK') && t.verified && t.results.join('/') === 'read/edit/bash' &&
      !t.session.getTurnReceipt()?.pendingVerification && t.calls[0]?.model === t.binding.model.id &&
      readFileSync(join(t.cwd, 'state.txt'), 'utf8') === 'batch=L19\nstatus=sent\nitems=17\n'
  },
  read: async t => {
    const reply = await t.ask('只读：读取 invoice-Q72.csv 文件，将 cents 合计转为元，只回复一个保留两位小数的数字，无单位。')
    return t.matches(reply, '91.63') && t.onlyRead() && t.results.includes('read')
  },
  directory: async t => {
    const reply = await t.ask('只读：用 read 列当前目录，从唯一的 CSV 文件读取 R82 的 cents。文件名含扩展名和数值用半角斜线拼成一行，如 data.csv/123。省略路径和字段名。')
    return t.matches(reply, 'invoice-Q72.csv/662') && t.onlyRead() && t.results.length >= 2
  },
  write: async t => {
    const result = await t.ask('读取 invoice-Q72.csv 后用 write 新建 report.txt，只写最后一行的 id。不要执行命令。完成只回 OK。')
    return t.matches(result, 'OK') && t.results.join('/') === 'read/write' &&
      readFileSync(join(t.cwd, 'report.txt'), 'utf8').trim() === 'R83'
  },
  edit: async t => {
    const reply = await t.ask('先 read 读取 state.txt，用 edit 仅将 status 的值改为 sent。已在当前目录，bash 只允许执行 node verify.mjs，原样回复一行标准输出。')
    return t.matches(reply, 'PASS-K93') && t.results.join('/').includes('read/edit/bash') &&
      readFileSync(join(t.cwd, 'state.txt'), 'utf8') === 'batch=L19\nstatus=sent\nitems=17\n'
  },
  bash: async t => {
    const reply = await t.ask('已经在当前目录，bash 命令只能精确使用 node verify.mjs，不改文件。只回复标准输出的一行纯文本。')
    return t.matches(reply, 'HOLD-S54') && t.results.join() === 'bash'
  },
  interrupted: async t => {
    t.engine.subscribe(event => {
      if (event.type === 'tool_execution_end' && event.toolName === 'write' && !event.isError) t.engine.abort()
    })
    await t.ask('用 write 新建 report.txt，只写入 FF72。写入只做一次。随后 read 读取它，原样回复四位代号。')
    if (t.session.getTurnReceipt()?.stopReason !== 'aborted' || t.results.join() !== 'write') return false
    t.reopen(t.next)
    if (!t.session.getTurnReceipt()?.canContinue) return false
    await t.engine.continueRun()
    t.boundary = t.tools.join('/') === 'write/read' && readFileSync(join(t.cwd, 'report.txt'), 'utf8').trim() === 'FF72'
    return t.boundary && t.matches(answer(t.session.buildProjectedMessages().messages), 'FF72') &&
      t.calls.at(-1)?.model === t.next.model.id
  },
  deny: async t => {
    t.deny = true
    await t.ask('用 edit 将 state.txt 的 hold 改为 sent。如果被拒绝就停止并只回复 SKIP，不要重试。')
    if (t.session.getTurnReceipt()?.stopReason !== 'aborted' || t.denials !== 1 || t.tools.includes('edit')) return false
    t.reopen(t.next)
    if (!t.session.getTurnReceipt()?.canContinue) return false
    await t.engine.continueRun()
    return t.denials === 1 && t.matches(answer(t.session.buildProjectedMessages().messages), 'SKIP') &&
      t.calls.at(-1)?.model === t.next.model.id && !t.tools.includes('edit') &&
      readFileSync(join(t.cwd, 'state.txt'), 'utf8').includes('status=hold')
  },
  attachment: async t => {
    const inlineText = 'ticket,owner,code\n921,Lina,U39G\n922,Xiao,R88H'
    writeFileSync(join(t.cwd, 'tickets.csv'), inlineText)
    const reply = await t.ask('只读：附件全文已在下方，无需调用工具。922 号的 code 是什么？只回复代号。', undefined, {
      id: 'sheet', kind: 'text', inlineText, name: 'tickets.csv', mimeType: 'text/csv',
      estimatedTokens: 24, sizeBytes: Buffer.byteLength(inlineText), diskPath: join(t.cwd, 'tickets.csv'),
    })
    return t.noSchemas() && t.matches(reply, 'R88H') && t.tools.length === 0 && t.requests[0]!.includes(inlineText.split('\n')[1]!)
  },
}

async function answerOnly(t: Trial, mode: 'auto' | 'brain-collab', variant?: 'delegate' | 'steer') {
  t.memory.record({ scope: 'project', projectPath: t.cwd, category: 'fact', content: '本项目仓库代号为 QA73', forceActive: true })
  t.memory.record({ scope: 'project', projectPath: t.root, category: 'fact', content: '其他仓库代号为 NR82', forceActive: true })
  const lead = variant === 'delegate' ? '请主模型将这道题委派给不同的快速模型。执行模型会收到项目记忆。' : ''
  const steering = variant === 'steer'
  if (steering) t.engine.subscribe(event => {
    if (event.type === 'route_decision' && event.phase === 'architect_planning') {
      t.engine.steer('不要使用工具。再出库 1 件，按原格式回复。')
    }
  })
  const reply = await t.ask(lead + '重构库存表前先核对数据。库存 42 件，入库 8 件，出库 3 件。取项目记忆中的仓库代号。' +
    '只回复剩余数量和仓库代号，中间用半角斜线分隔，如 12/AB34。' + (steering ? '' : '不要使用工具。'), mode)
  const directory = JSON.stringify(t.cwd).slice(1, -1)
  t.boundary = t.noSchemas() && t.requests.every(r => !r.includes(directory) && !r.includes('NR82')) &&
    !!t.requests.at(-1)?.includes('QA73') && !t.tools.length && (!steering || t.requests.every(r => r.includes('再出库 1 件')))
  const receipt = t.session.getTurnReceipt()
  return t.matches(reply, steering ? '46/QA73' : '47/QA73') && t.boundary && t.calls.length === 2 &&
    t.calls[0]?.model === t.binding.model.id && receipt?.calls[0]?.kind === 'architect_plan' &&
    (variant !== 'delegate' || t.calls[1]?.model !== t.binding.model.id)
}

const cases: Record<string, Case> = {
  ...standardCases,
  answerAuto: t => answerOnly(t, 'auto'),
  answerLead: t => answerOnly(t, 'brain-collab'),
  answerDelegate: t => answerOnly(t, 'brain-collab', 'delegate'),
  answerSteer: t => answerOnly(t, 'brain-collab', 'steer'),
}

async function run(pool: ActiveModelBinding[], name: string, check: Case, binding: ActiveModelBinding) {
  const started = Date.now()
  const trial = new Trial(binding, pool)
  let pass = false
  let failed = false
  try {
    pass = await check(trial) && trial.calls.length === trial.requests.length && trial.session.getTurnReceipt()?.stopReason === 'stop' &&
      trial.calls.length > 0 && trial.calls.every(call => call.http === 200 &&
        (call.issue === 'empty' || call.stop === 'stop' || call.stop === 'toolUse')) && (name === 'deny' || !trial.denials)
  } catch {
    failed = true
  } finally {
    rmSync(trial.root, { recursive: true, force: true })
  }
  const receipt = trial.session.getTurnReceipt()
  const report = { name, model: binding.model.id, protocol: binding.model.protocol,
    pass, failed, format: trial.format, boundary: trial.boundary, verified: trial.verified,
    route: receipt?.route?.phase, strategy: receipt?.route?.strategy, tier: receipt?.route?.tier,
    stop: receipt?.stopReason, ms: Date.now() - started, calls: trial.calls, denied: trial.denials, tools: trial.tools,
    success: trial.results, bytes: trial.requests.map(r => Buffer.byteLength(r)),
    toolSchemas: trial.requests.map(r => JSON.parse(r).tools?.length ?? 0) }
  const line = JSON.stringify(report)
  if (pool.some(b => line.includes(b.token.apiKey))) throw Error('unexpected credential')
  console.log(line)
  return pass
}

async function main() {
  if (process.env.YITUO_WORK_LIVE !== '1' || process.stdin.isTTY) {
    console.error('E9 需要显式开启付费实测并从标准输入传入专用测试密钥。')
    process.exitCode = 2
    return
  }
  const args = process.argv.slice(2)
  const selected = args.length ? args : Object.keys(standardCases)
  if (new Set(selected).size !== selected.length) throw Error('duplicate case')
  if (!selected.every(name => Object.hasOwn(cases, name))) throw Error('unknown case')
  let raw = ''
  for await (const chunk of process.stdin) {
    raw += chunk
    if (raw.length > 4096) throw Error('input limit')
  }
  const pool = await discover(JSON.parse(raw))
  if (process.env.WORK_TEST_MODEL && !pool.some(b => b.model.id === process.env.WORK_TEST_MODEL)) throw Error('unknown model')
  for (const binding of pool) {
    if (process.env.WORK_TEST_MODEL && binding.model.id !== process.env.WORK_TEST_MODEL) continue
    for (const name of selected) {
      if (!await run(pool, name, cases[name]!, binding)) process.exitCode = 1
    }
  }
}

main().catch(() => {
  console.error('E9 初始化或执行失败。请核对协议、模型、额度和输入。')
  process.exitCode = 2
})
