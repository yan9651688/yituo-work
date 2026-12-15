import { appendFileSync, existsSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCoreTools, evaluateToolApproval, type CoreToolsOptions } from '../src/tools'
import { truncateHead, truncateTail } from '../src/truncate'
import type { ToolExecutionContext, ToolExecutionResult } from '../src/types'

let ctx: ToolExecutionContext
let file: string
const path = 'note.txt'

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), 'work-atomic-'))
  ctx = { cwd, artifactDir: join(cwd, 'logs') }
  file = join(cwd, path)
  writeFileSync(file, 'one two')
})

afterEach(() => rmSync(ctx.cwd, { recursive: true, force: true }))

function run(name: string, args: Record<string, unknown>, options?: CoreToolsOptions, overrides?: Partial<ToolExecutionContext>) {
  const tool = createCoreTools(options).find(t => t.name === name)!
  return tool.execute('test', args, { ...ctx, ...overrides })
}

function text(result: ToolExecutionResult) {
  return result.content.map(block => block.type === 'text' ? block.text : '').join('')
}

describe('工作区审批', () => {
  it('只自动处理项目内文件，目录链接目标以真实路径为准', () => {
    const subproject = join(ctx.cwd, 'child')
    mkdirSync(subproject)
    symlinkSync(ctx.cwd, join(subproject, 'shared'), 'junction')
    for (const name of ['read', 'write', 'edit']) {
      expect(evaluateToolApproval('auto-workspace-write', name, { path: 'shared/folder/index.txt' }, subproject))
        .toMatchObject({ needsApproval: true, outsideWorkspace: true })
      expect(evaluateToolApproval('auto-workspace-write', name, { path: 'folder/index.txt' }, subproject))
        .toMatchObject({ needsApproval: false, outsideWorkspace: false })
    }
  })

  it('自动写入仅限文件，组合命令与执行脚本另行确认', () => {
    for (const command of ['npm test', 'pwd && ls', 'git branch new', 'ls > result']) {
      expect(evaluateToolApproval('auto-workspace-write', 'bash', { command }, ctx.cwd).needsApproval).toBe(true)
    }
  })
})

describe('write / edit', () => {
  it.each([
    ['write', {}],
    ['write', { content: null }],
    ['write', { content: 0 }],
    ['edit', { oldText: 'one' }],
    ['edit', { old_text: 'one', new_text: null }],
    ['edit', { edits: [{ oldText: 'one', newText: 'new' }, { oldText: 'two' }] }],
    ['edit', { edits: [{ oldText: 'one', newText: 'new' }, null] }],
    ['edit', { edits: JSON.stringify([{ old_text: 'one', new_text: false }]) }],
  ] as const)('%s 拒绝不完整的参数 %j，原文件不变', async (name, args) => {
    const result = await run(name, { path, ...args })
    expect(readFileSync(file, 'utf8')).toBe('one two')
    expect(result.isError).toBe(true)
  })

  it('显式空串允许替换为空和清空文件', async () => {
    expect((await run('edit', { path, old_text: 'one ', new_text: '' })).isError).toBeFalsy()
    expect(readFileSync(file, 'utf8')).toBe('two')
    expect((await run('write', { path, content: '' })).isError).toBeFalsy()
    expect(readFileSync(file, 'utf8')).toBe('')
  })

  it.each(['write', 'edit'])('%s 内容相同时保留时间戳，明确报告未改动', async name => {
    utimesSync(file, 1600000000, 1600000000)
    const before = statSync(file).mtimeMs
    const result = await run(name, name === 'write' ? { path, content: 'one two' } :
      { path, edits: [{ oldText: 'two', newText: '2' }, { oldText: '2', newText: 'two' }] })
    expect(statSync(file).mtimeMs).toBe(before)
    expect(result.isError).toBeFalsy()
    expect(text(result)).toContain('未改动')
    expect(result.details?.changed).toBe(false)
    expect(result.details?.patch).toBeUndefined()
  })

  it.each(['write', 'edit'])('%s 等待同路径写锁时被取消，后续修改仍按顺序执行', async name => {
    const controller = new AbortController()
    const first = run('write', { path, content: 'first two' })
    const cancelled = run(name, { path, content: 'wrong two', oldText: 'first', newText: 'wrong' }, undefined, { signal: controller.signal })
    const last = run('edit', { path, oldText: 'two', newText: 'last' })
    controller.abort()
    const [a, b, c] = await Promise.all([first, cancelled, last])
    expect(a.isError || c.isError).toBeFalsy()
    expect(readFileSync(file, 'utf8')).toBe('first last')
    expect(b.isError).toBe(true)
    expect(b.details?.aborted).toBe(true)
  })

  it.each(['write', 'edit'])('%s 读取原文期间取消，不提交修改', async name => {
    const controller = new AbortController()
    const writing = run(name, { path, content: 'new', oldText: 'one', newText: 'new' }, undefined, { signal: controller.signal })
    queueMicrotask(() => controller.abort())
    expect((await writing).details?.aborted).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('one two')
  })

  it('已取消的写入不新建目录，读取也不生成副本', async () => {
    ctx.signal = AbortSignal.abort()
    const write = await run('write', { path: 'new/file', content: 'one' })
    const read = await run('read', { path }, { maxBytes: 2 })
    expect(existsSync(join(ctx.cwd, 'new'))).toBe(false)
    expect(existsSync(ctx.artifactDir)).toBe(false)
    expect(write.details?.aborted && read.details?.aborted).toBe(true)
  })
})

describe('read / bash', () => {
  it('默认只读前 400 行，按提示可接着读', async () => {
    const lines = Array.from({ length: 401 }, (_, i) => String(i + 1))
    writeFileSync(file, lines.join('\n'))
    const first = await run('read', { path })
    expect(first.details?.outputLines).toBe(400)
    expect(text(first)).toContain('offset=401')
    expect(text(await run('read', { path, offset: 401 }))).toBe('401')
    expect(readFileSync(String(first.details?.fullOutputPath), 'utf8')).toBe(lines.join('\n'))
  })

  it('超长单行按 UTF-8 字节续读，不跳过行尾', async () => {
    writeFileSync(file, '中文中文尾\n下一行')
    const options = { maxBytes: 7 }
    const first = await run('read', { path }, options)
    expect(text(first).split('\n')[0]).toBe('中文')
    expect(text(first)).toContain('offset=1')
    expect(text(first)).toContain('byteOffset=6')
    const second = await run('read', { path, offset: 1, byteOffset: 6 }, options)
    expect(text(second).split('\n')[0]).toBe('中文')
    expect(text(second)).toContain('byteOffset=12')
    const third = await run('read', { path, offset: 1, byteOffset: 12 }, options)
    expect(text(third).split('\n')[0]).toBe('尾')
    expect(text(third)).toContain('offset=2')
  })

  it.each(['截断', '同名替换', '行内改写'])('续读前发生%s，拒绝串页直到重新从头读取', async kind => {
    const read = createCoreTools({ maxBytes: 9 }).find(t => t.name === 'read')!
    const get = (args: Record<string, unknown>) => read.execute('page', { path, ...args }, ctx)
    const old = kind === '行内改写' ? 'abcdefghijklmnop' : 'first\nsecond'
    const next = kind === '截断' ? 'short' : kind === '同名替换' ? 'other\nabcdef' : '1234567890abcdef'
    writeFileSync(file, old)
    const first = await get({ limit: 1 })
    const cursor = { offset: first.details!.nextOffset, byteOffset: first.details!.nextByteOffset }
    if (kind === '同名替换') {
      writeFileSync(file + '.new', next)
      renameSync(file + '.new', file)
    } else {
      writeFileSync(file, next)
      utimesSync(file, 1600000000, 1600000000)
    }
    const stale = await get(cursor)
    expect(stale.isError).toBe(true)
    expect(text(stale)).toContain('文件已变化')
    expect(text(stale)).not.toContain('abcdef')
    expect((await get(cursor)).isError).toBe(true)
    expect(text(await get({}))).toContain(next.slice(0, 5))
    if (kind !== '截断') expect(text(await get(cursor))).toContain('abcdef')
    expect(existsSync(ctx.artifactDir)).toBe(false)
  })

  it('只取大文件的指定页，保留跨缓冲区的中文和下一行，不生成重复副本', async () => {
    const prefix = 'a'.repeat(65535)
    writeFileSync(file, prefix + '中\n')
    for (let i = 0; i < 80; i++) appendFileSync(file, prefix + '\n')
    appendFileSync(file, '最后一行')
    const start = await run('read', { path, byteOffset: 65535, limit: 1 })
    expect(text(start).split('\n')[0]).toBe('中')
    expect(start.details?.nextOffset).toBe(2)
    expect(start.details?.fullOutputPath).toBe(file)
    expect(text(await run('read', { path, offset: 82 }))).toBe('最后一行')
    expect((await run('read', { path, offset: 81, byteOffset: 65536 })).isError).toBe(true)
    expect(existsSync(ctx.artifactDir)).toBe(false)
  })

  it('指定首行读取后在源文件内续读，不会把全本复制进会话', async () => {
    writeFileSync(file, '第一行\n' + 'b'.repeat(13000))
    const first = await run('read', { path })
    expect(first.details?.fullOutputPath).toBe(file)
    expect(first.details?.nextOffset).toBe(2)
    expect(existsSync(ctx.artifactDir)).toBe(false)
  })

  it('行内偏移不能落在多字节字符中间，也不能跨到下一行', async () => {
    writeFileSync(file, '中\n文')
    for (const byteOffset of [1, 4]) {
      expect((await run('read', { path, byteOffset })).isError).toBe(true)
    }
  })

  it('只保留一行时，末尾换行不能挤掉最后的错误', () => {
    expect(truncateTail('前文\n错误\n', { maxLines: 1 }).content).toBe('错误')
  })

  it('截断保留完整字符和带换行的大单行末尾', () => {
    expect(truncateHead('中文', { maxBytes: 5 })).toMatchObject({ content: '中', outputBytes: 3 })
    expect(truncateTail('中文', { maxBytes: 5 })).toMatchObject({ content: '文', outputBytes: 3 })
    expect(truncateTail('前'.repeat(10) + '错误\n', { maxBytes: 7 }).content).toBe('错误\n')
  })

  it('超过 12 KiB 的命令输出在执行期间落盘，保留中文、末尾错误和退出码', async () => {
    const unit = '甲乙🙂'
    const body = unit.repeat(220_000)
    const ending = '失败\n'
    let streamed = false
    let bytes = 0
    let broken = false
    ctx.onUpdate = chunk => {
      bytes += Buffer.byteLength(chunk)
      broken ||= chunk.includes('�')
      if (bytes > 1024 * 1024 && existsSync(ctx.artifactDir)) streamed ||= readdirSync(ctx.artifactDir).length > 0
    }
    const result = await run('bash', {
      command: `node -e "process.stdout.write('${unit}'.repeat(220000) + '失败\\n'); process.exitCode = 3"`,
    })
    expect(streamed).toBe(true)
    expect(broken).toBe(false)
    expect(result.isError).toBe(true)
    expect(result.details).toMatchObject({ exitCode: 3, truncated: true, totalBytes: Buffer.byteLength(body + ending) })
    expect(Buffer.byteLength(text(result))).toBeLessThan(13 * 1024)
    expect(text(result)).toContain('失败')
    expect(text(result)).not.toContain('�')
    expect(readFileSync(String(result.details?.fullOutputPath), 'utf8') === body + ending).toBe(true)
  })

  it('仅超出行数时也保留最后 400 行和完整日志', async () => {
    const command = 'node -e "process.stdout.write(Array.from({length:401}, (_,i)=>i+1).join(\'\\n\'))"'
    const result = await run('bash', { command })
    expect(result.details).toMatchObject({ totalLines: 401, truncated: true, exitCode: 0 })
    expect(text(result).split('\n').slice(-400)[0]).toBe('2')
    expect(text(result).endsWith('\n401')).toBe(true)
    expect(readFileSync(String(result.details?.fullOutputPath), 'utf8').split('\n')).toHaveLength(401)
  })

  it.each(['read', 'bash'])('%s 在日志目录不可用时保留正文，只有需要写日志的命令才提示失败', async name => {
    const result = await run(name, { path, command: 'echo one two' }, { maxBytes: 5 }, { artifactDir: file })
    expect(result.details?.truncated).toBe(true)
    expect(text(result)).toContain(name === 'read' ? 'one' : 'two')
    if (name === 'bash') expect(text(result)).toMatch(/失败|未保存/)
    else {
      expect(result.details?.fullOutputPath).toBe(file)
      expect(text(result)).toContain('byteOffset=5')
      expect(text(result)).not.toMatch(/失败|未保存/)
    }
    expect(readFileSync(file, 'utf8')).toBe('one two')
  }, 3000)

  it('小命令不留副本，stderr 也保留完整中文', async () => {
    const result = await run('bash', { command: 'node -e "process.stderr.write(\'完成🙂\')"' })
    expect(text(result)).toBe('完成🙂')
    expect(result.details?.truncated).toBe(false)
    expect(existsSync(ctx.artifactDir)).toBe(false)
  })

  it('超时返回已收到的内容，并与主动中止区分', async () => {
    const command = 'node -e "console.log(\'running\'); setTimeout(()=>{}, 10000)"'
    const result = await run('bash', { command, timeoutMs: 1000 })
    expect(result.isError).toBe(true)
    expect(result.details).toMatchObject({ aborted: false, timedOut: true })
    expect(text(result)).toContain('running')
  })

  it('分段读取已有日志不重复生成整份副本', async () => {
    const options = { maxBytes: 5 }
    const command = await run('bash', { command: 'echo 1234567890123456' }, options)
    const logPath = String(command.details?.fullOutputPath)
    const first = await run('read', { path: logPath }, options)
    const second = await run('read', { path: logPath, byteOffset: 5 }, options)
    expect(text(first).startsWith('12345')).toBe(true)
    expect(text(second).startsWith('67890')).toBe(true)
    expect(readdirSync(ctx.artifactDir)).toHaveLength(1)
  })

  it('已取消的命令不启动 shell', async () => {
    const result = await run('bash', { command: 'echo hi' }, undefined, {
      cwd: join(ctx.cwd, 'missing'), signal: AbortSignal.abort(),
    })
    expect(result.isError).toBe(true)
    expect(result.details).toMatchObject({ aborted: true, exitCode: 130 })
  })

  it('输出过程中中止，保留已收到的日志并关闭命令', async () => {
    const controller = new AbortController()
    const result = await run('bash', { command: 'node -e "console.log(\'begin\'); setTimeout(()=>{}, 10000)"', timeoutMs: 3000 },
      { maxBytes: 4 }, { signal: controller.signal, onUpdate: () => controller.abort() })
    expect(result.isError).toBe(true)
    expect(result.details).toMatchObject({ aborted: true, timedOut: false })
    expect(readFileSync(String(result.details?.fullOutputPath), 'utf8')).toContain('begin')
  })
})

describe('用 read 浏览目录', () => {
  it('逐页只返回本层的名字，目录可辨认，链接不展开', async () => {
    mkdirSync(join(ctx.cwd, 'drafts'))
    writeFileSync(join(ctx.cwd, 'drafts', 'private'), 'not returned')
    symlinkSync(join(ctx.cwd, 'drafts'), join(ctx.cwd, 'alias'), 'junction')
    const tool = createCoreTools({ maxLines: 2 }).find(t => t.name === 'read')!
    const page = await tool.execute('a', { path: '.' }, ctx)
    expect(page.details).toMatchObject({ directory: true, truncated: true, nextOffset: 3, path: '.' })
    const tail = await tool.execute('b', { path: '.', offset: 3 }, ctx)
    expect(tail.details).toMatchObject({ truncated: false, outputLines: 1 })
    const lines = text(page).split('\n').slice(0, 2).concat(text(tail)).sort()
    expect(lines).toEqual(['alias@', 'drafts/', 'note.txt'])
    expect(text(page) + text(tail)).not.toContain('private')
  })

  it('空目录可读，最小字节预算不会进入无限续读', async () => {
    mkdirSync(join(ctx.cwd, 'empty'))
    expect(text(await run('read', { path: 'empty' }))).toBe('[空目录]')
    const blocked = await run('read', { path: '.' }, { maxBytes: 1 })
    expect(blocked.isError).toBe(true)
    expect(blocked.details?.nextOffset).toBeUndefined()
    const page = await run('read', { path: '.' }, { maxBytes: 8 })
    expect(page.details).toMatchObject({ outputLines: 1, nextOffset: 2 })
  })

  it('续读期间增删文件要求重新开始，拒绝行内偏移', async () => {
    writeFileSync(join(ctx.cwd, 'a'), '')
    const tool = createCoreTools().find(t => t.name === 'read')!
    await tool.execute('a', { path: '.', limit: 1 }, ctx)
    writeFileSync(join(ctx.cwd, 'b'), '')
    const stale = await tool.execute('b', { path: '.', offset: 2 }, ctx)
    expect(stale.isError).toBe(true)
    expect(text(stale)).toContain('已变化')
    expect((await run('read', { path: '.', byteOffset: 3 })).isError).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('文件名中的换行只占目录清单一行', async () => {
    writeFileSync(join(ctx.cwd, 'two\nlines'), '')
    const result = await run('read', { path: '.' })
    expect(text(result).split('\n')).toHaveLength(2)
    expect(text(result)).toContain('two\\nlines')
  })
})
