import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { runInBackground } from './background'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { MockYituoDesktopServer } from '../../dev/mock-gateway'
import manifest from '../../package.json' with { type: 'json' }

const root = resolve(import.meta.dirname, '../..')
const executablePath = process.env.YITUO_WORK_CONTINUITY_EXE
const previous = process.env.YITUO_WORK_UPGRADE_FROM
const baseline = process.env.YITUO_WORK_UPGRADE_VERSION || '1.2.2'
const shots = join(root, 'test-results', previous ? 'upgrade' : 'continuity')
const fakeKey = 'sk-e2e-mixed-local'
const prod = !!executablePath

test('两项目四模型，审批中止、用量、长期记忆与重启接续', async () => {
  test.setTimeout(150_000)
  mkdirSync(shots, { recursive: true })
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'work-continuity-')))
  const directory = prod ? home : join(home, '.yituo-work-data')
  const cwd = join(home, 'workspace')
  const second = join(home, '设计组')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  mkdirSync(second)
  writeFileSync(join(second, 'export-policy.md'), '导出时金额保留两位小数，按四舍五入处理。')
  const file = join(cwd, 'src', 'app.ts')
  const original = 'export const multiply = (a: number, b: number) => { return a * b + 1 }'
  writeFileSync(file, original)
  const server = new MockYituoDesktopServer(fakeKey)
  const origin = await server.start()
  const errors: string[] = []
  let app!: ElectronApplication
  let page!: Page
  let current = executablePath
  const installMac = (exe: string) => {
    const bundle = resolve(exe, '../../..')
    expect(exe).toBe(join(bundle, 'Contents/MacOS/易拓·Work'))
    const target = join(home, '易拓·Work.app')
    execFileSync('/usr/bin/ditto', [bundle, target])
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', target])
    return join(target, 'Contents/MacOS/易拓·Work')
  }
  const launch = async (binary = current) => {
    if (previous) console.log('Launching packaged Work')
    app = await electron.launch(binary ? {
      executablePath: binary, args: ['--user-data-dir=' + home],
    } : {
      args: [join(root, 'out', 'main', 'index.js')],
      env: { ...process.env, YITUO_WORK_DEV: '1', YITUO_WORK_TEST_HOME: home,
        YITUO_WORK_ORIGIN: origin, YITUO_WORK_NO_EXTERNAL_OPEN: '1' },
    })
    if (previous) console.log('Waiting for Work window')
    page = await app.firstWindow({ timeout: 40_000 })
    await runInBackground(app)
    page.on('console', msg => { if (['error', 'warning'].includes(msg.type())) errors.push(msg.text()) })
    page.on('pageerror', err => errors.push(err.message))
    await page.waitForLoadState('domcontentloaded')
    if (previous) console.log('Work window ready', await app.evaluate(({ app }) => app.getVersion()))
  }
  const el = (id: string) => page.getByTestId(id)
  const shot = async (name: string) => page.screenshot({ path: join(shots, name + '.png'), scale: 'css' })
  const boot = () => page.evaluate(() => window.yituoWork.bootstrap())
  const select = async (id: string) => {
    await el('thread-item-' + id).click()
    await expect(el('thread-item-' + id)).toHaveAttribute('data-active', 'true')
  }
  const choose = async (id: string) => {
    await el('btn-model-trigger').click()
    await el('model-opt-' + id).click()
    await expect(el('btn-model-trigger')).toContainText(id)
  }
  const enter = async (text: string) => {
    await el('composer-input').fill(text)
    await el('btn-send').click()
  }
  const send = async (text: string) => {
    const count = server.requests.length
    await enter(text)
    await expect.poll(() => server.requests.length).toBeGreaterThan(count)
    await expect(el('btn-send')).toBeVisible()
    await expect(el('turn-usage')).toBeVisible()
    await expect.poll(async () => (await boot()).activeSnapshot?.receipt?.stopReason).toBe('stop')
    return JSON.stringify(server.requests.at(-1)?.body)
  }
  const addMemory = async (text: string) => {
    await el('input-global-memory').fill(text)
    await el('btn-add-global-memory').click()
    await expect(el('global-memory-item').filter({ hasText: text })).toHaveCount(1)
  }
  const refresh = async () => {
    await page.reload()
    await expect(el('composer-input')).toBeVisible()
  }
  const overlayMetrics = async () => page.evaluate(() => {
    const selectors = ['btn-send', 'btn-model-trigger', 'composer-input', 'btn-toggle-memory', 'btn-thinking-trigger']
    const elements = selectors.map(id => document.querySelector<HTMLElement>('[data-testid="' + id + '"]')).filter(e => !!e)
    const rects = elements.map(e => e.getBoundingClientRect())
    const outside = rects.filter(r => r.left < -1 || r.right > innerWidth + 1 || r.top < 0 || r.bottom > innerHeight).length
    const overlap = rects.some((r, i) => rects.slice(i + 1).some(b =>
      r.left < b.right && b.left < r.right && r.top < b.bottom && b.top < r.bottom))
    return { outside, overlap, overflow: document.documentElement.scrollWidth - innerWidth }
  })
  let unblock: (() => void) | undefined
  try {
    if (previous) {
      expect(executablePath).toBeTruthy()
      expect(manifest.version).not.toBe(baseline)
    }
    await launch(previous && process.platform === 'darwin' ? installMac(previous) : previous)
    await el('btn-toggle-byok').click()
    await el('input-byok-baseurl').fill(origin + '/v1')
    await el('input-byok-key').fill(fakeKey)
    await el('btn-submit-byok').click()
    await expect(el('composer-input')).toBeVisible()
    const start = await boot()
    expect(start.isDev).toBe(!prod)
    if (previous) {
      expect(start.version).toBe(baseline)
      const stored = readFileSync(join(home, 'secrets.json'), 'utf8')
      expect(Object.keys(JSON.parse(stored)).length).toBeGreaterThan(0)
      expect(stored.includes(fakeKey)).toBe(false)
      console.log(start.version, 'saved a synthetic connection in the isolated profile')
    }
    expect(start.models).toHaveLength(4)
    expect(start.settings.approvalMode).toBe('ask-write-and-bash')
    expect(start.settings.globalMemoryMode).toBe('confirm')
    expect(start.projects[0]?.path).toBe(cwd)
    expect(JSON.stringify(start)).not.toContain(fakeKey)
    const first = start.activeThreadId!
    await expect(el('starters')).toBeVisible()
    await el('starters').getByRole('button', { name: '审查改动' }).click()
    await expect(el('composer-input')).toHaveValue(/审查/)
    await expect(el('composer-input')).toBeFocused()
    expect(server.requests).toHaveLength(0)
    await el('composer-input').fill('')
    await enter('请修复 src/app.ts 中的乘法')
    await expect(el('approval-card')).toContainText('src/app.ts')
    await expect(el('approval-card')).not.toContainText('oldText')
    await expect(el('approval-preview').locator('code')).toHaveText(['return a * b + 1', 'return a * b'])
    const pending = (await boot()).activeSnapshot!.approval!
    await shot('01-approval')
    const attempt = await page.evaluate(async id => {
      const w = window.yituoWork
      const snap = await w.getThread(id)
      const args = { threadId: id, modelId: 'gpt-5.4', tokenId: 'primary', thinkingLevel: 'high' as const, routingMode: 'manual' as const }
      const results = await Promise.allSettled([
        w.sendPrompt({ ...args, text: '不应发送第二条' }), w.switchModel(args),
        w.updateWorkingMemory(id, { ...snap.workingMemory, goal: '禁止覆盖' }),
      ])
      const compact = await w.compactThread(id)
      return [results.map(r => r.status), compact.status]
    }, first)
    expect(attempt).toEqual([['rejected', 'rejected', 'rejected'], 'blocked'])
    expect(await page.evaluate(async id => window.yituoWork.setThreadArchived(id, true)
      .then(() => 'archived', () => 'busy'), first)).toBe('busy')
    await el('btn-new-thread').click()
    await expect(el('active-thread-title')).toHaveText('新会话')
    const other = (await boot()).activeThreadId!
    expect(other).not.toBe(first)
    await expect(el('approval-card')).toHaveCount(0)
    await expect(el('starters')).toBeVisible()
    await expect(el('thread-item-' + first)).toContainText('待确认')
    await refresh()
    await expect(el('thread-item-' + first)).toContainText('待确认')
    await expect(el('archive-thread-' + first)).toHaveCount(0)
    await expect(el('approval-card')).toHaveCount(0)
    await choose('claude-sonnet-4-6')
    await el('composer-input').fill('留给第二条会话的草稿')
    await select(first)
    await expect(el('approval-card')).toBeVisible()
    await expect(el('composer-input')).toHaveValue('')
    await el('btn-abort').click()
    await expect(el('btn-continue-thread')).toBeVisible()
    await expect(el('approval-card')).toHaveCount(0)
    const late = await page.evaluate(async approval => {
      return window.yituoWork.resolveApproval(approval.threadId, approval.request.toolCallId, 'allow-once')
        .then(() => 'accepted', () => 'expired')
    }, pending)
    expect(late).toBe('expired')
    expect(readFileSync(file, 'utf8')).toBe(original)
    await choose('claude-sonnet-4-6')
    await el('btn-continue-thread').click()
    await expect(el('btn-continue-thread')).toHaveCount(0)
    await expect(el('btn-send')).toBeVisible()
    expect(server.requests.at(-1)?.model).toBe('claude-sonnet-4-6')
    expect(JSON.stringify(server.requests.at(-1)?.body)).toContain('未执行')
    const firstResult = (await boot()).activeSnapshot!
    expect(firstResult.entries.filter(e => e.type === 'message' && e.message.role === 'user')).toHaveLength(1)
    expect(firstResult.entries.some(e => e.type === 'model_change' && e.modelId === 'claude-sonnet-4-6')).toBe(true)
    expect(firstResult.workingMemory.goal).not.toContain('禁止覆盖')
    await el('btn-toggle-memory').click()
    await el('working-goal-edit').click()
    await el('memory-editor').clear()
    await el('working-next-input').fill('核实运费尾差')
    await expect(el('working-memory-card')).toContainText('请填写目标')
    await expect(el('memory-save')).toBeDisabled()
    await el('memory-editor').fill('保留原有四舍五入逻辑')
    await expect(el('working-memory-card')).not.toContainText('请填写目标')
    await el('memory-save').click()
    await expect(el('working-memory-card')).toContainText('保留原有四舍五入逻辑')
    await expect(el('working-memory-card')).toContainText('核实运费尾差')
    await addMemory('仅甲项目使用青蓝色')
    await el('input-global-memory').fill(' 仅甲项目使用青蓝色  ')
    await expect(el('btn-add-global-memory')).toBeDisabled()
    await el('input-global-memory').clear()
    await el('memory-scope').selectOption('global')
    await addMemory('汇报时使用简体中文')
    await el('memory-filter').selectOption('project')
    await expect(el('global-memory-item')).toHaveCount(1)
    await expect(el('global-memory-item')).toContainText('仅甲项目使用青蓝色')
    await el('memory-filter').selectOption('global')
    await expect(el('global-memory-item')).toHaveCount(1)
    await el('memory-filter').selectOption('all')
    await el('global-memory-item').filter({ hasText: '简体中文' }).getByTestId('memory-edit').click()
    await el('memory-editor').fill('汇报时使用简明中文')
    await el('memory-save').click()
    const shared = el('global-memory-item').filter({ hasText: '简明中文' })
    await expect(shared).toHaveCount(1)
    await shared.getByTestId('memory-delete').click()
    await expect(shared).toHaveCount(0)
    const deletedRequest = await send('核实当前规则')
    expect(deletedRequest).not.toContain('汇报时使用简明中文')
    expect(deletedRequest).toContain('仅甲项目使用青蓝色')
    expect(deletedRequest).toContain('保留原有四舍五入逻辑')
    expect(deletedRequest).toContain('核实运费尾差')
    await el('memory-undo').click()
    await expect(shared).toHaveCount(1)
    await send('请记住：本项目约定：报表按部门排序')
    const candidate = el('global-memory-item').filter({ hasText: '报表按部门排序' })
    await expect(candidate).toContainText('待确认')
    await shot('02-memory')
    await select(other)
    await expect(el('composer-input')).toHaveValue('留给第二条会话的草稿')
    await expect(el('btn-model-trigger')).toContainText('claude-sonnet-4-6')
    await el('thread-item-' + other).hover()
    await el('archive-thread-' + other).click()
    await expect(el('thread-item-' + other)).toHaveCount(0)
    await expect(el('thread-item-' + first)).toHaveAttribute('data-active', 'true')
    expect(await page.evaluate(async id => window.yituoWork.getThread(id)
      .then(() => 'opened', () => 'unavailable'), other)).toBe('unavailable')
    await el('toggle-archive').click()
    await el('restore-thread-' + other).click()
    await expect(el('composer-input')).toHaveValue('留给第二条会话的草稿')
    await expect(el('btn-model-trigger')).toContainText('claude-sonnet-4-6')
    const beforeConfirm = await send('给出当前工作区规范')
    expect(beforeConfirm).toContain('汇报时使用简明中文')
    expect(beforeConfirm).toContain('仅甲项目使用青蓝色')
    expect(beforeConfirm).not.toContain('报表按部门排序')
    await candidate.getByTestId('memory-confirm').click()
    await expect(candidate).not.toContainText('待确认')
    expect(await send('检查新规则')).toContain('报表按部门排序')
    await el('memory-mode').selectOption('off')
    await expect.poll(async () => (await boot()).settings.globalMemoryMode).toBe('off')
    expect(await send('请记住：暂停期间不收录')).not.toContain('<global_memory>')
    await expect(el('global-memory-item')).toHaveCount(3)
    await candidate.getByTestId('memory-source').click()
    await expect(el('thread-item-' + first)).toHaveAttribute('data-active', 'true')
    expect(await send('继续查阅文件')).not.toContain('<global_memory>')
    await el('memory-mode').selectOption('confirm')
    await expect.poll(async () => (await boot()).settings.globalMemoryMode).toBe('confirm')
    const alias = join(home, '链接到设计组')
    symlinkSync(second, alias, 'junction')
    const linked = await page.evaluate(path => window.yituoWork.addProject(path), alias)
    expect(linked.projects).toHaveLength(2)
    expect(linked.projects.map(p => p.path)).toContain(second)
    const third = await page.evaluate(async path => {
      const w = window.yituoWork
      const { projects } = await w.addProject(path)
      return (await w.createThread(projects.find(p => p.path === path)!.id)).thread.id
    }, second)
    expect((await boot()).projects).toHaveLength(2)
    unlinkSync(alias)
    symlinkSync(cwd, alias, 'junction')
    await refresh()
    await el('composer-input').fill('只读：核实该工作区约定')
    await expect(el('readonly-scope')).toHaveText('只读')
    await expect(el('btn-send')).toBeEnabled()
    await shot('16-read-only')
    await el('composer-input').fill('把文件设为只读')
    await expect(el('readonly-scope')).toHaveCount(0)
    const separate = await send('只读：核实该工作区约定')
    expect(server.requests.at(-1)!.body.tools).toEqual([expect.objectContaining({ name: 'read' })])
    await expect(el('readonly-scope')).toHaveCount(0)
    console.log('手动只读只发送 read，修改草稿可解除只读标记。')
    expect(separate).toContain('汇报时使用简明中文')
    expect(separate).not.toContain('仅甲项目使用青蓝色')
    expect(separate).not.toContain('报表按部门排序')
    await el('btn-toggle-memory').click()
    await expect(el('global-memory-item')).toHaveCount(1)
    await el('btn-toggle-memory').click()
    await el('btn-model-trigger').click()
    await el('routing-mode-brain-collab').click()
    await expect(el('routing-topology-summary')).toBeVisible()
    await page.keyboard.press('Escape')
    const simpleStart = server.requests.length
    await send('你好')
    expect(server.requests.slice(simpleStart).map(r => r.model)).toEqual(['deepseek-v4.1-flash'])
    const beforePlan = server.requests.length
    server.pausePlanner = new Promise(resolve => { unblock = resolve })
    await enter('重构财务导出模块')
    await expect(el('route-decision-banner')).toContainText('规划')
    await expect.poll(() => server.requests.length).toBe(beforePlan + 1)
    await el('btn-abort').click()
    await expect(el('btn-continue-thread')).toBeVisible()
    unblock!()
    server.pausePlanner = undefined
    await expect(el('turn-usage')).toContainText('已停止')
    await select(other)
    await expect(el('btn-model-trigger')).toContainText('claude-sonnet-4-6')
    expect(server.requests).toHaveLength(beforePlan + 1)
    await select(third)
    await expect(el('btn-model-trigger')).toContainText('主导协作')
    await expect(el('btn-continue-thread')).toBeVisible()
    const begin = server.requests.length
    server.pausePlanner = new Promise(resolve => { unblock = resolve })
    await enter('审查导出规则，金额如何取整？')
    await expect.poll(() => server.requests.length).toBe(begin + 1)
    await el('btn-toggle-memory').click()
    await expect(el('working-goal-edit')).toBeDisabled()
    await expect(el('task-handoff')).toBeDisabled()
    await el('memory-mode').selectOption('off')
    await expect.poll(async () => (await boot()).settings.globalMemoryMode).toBe('off')
    expect((await boot()).activeSnapshot?.isRunning).toBe(true)
    expect(server.requests).toHaveLength(begin + 1)
    await shot('12-pause-in-flight')
    await el('btn-toggle-memory').click()
    unblock!()
    server.pausePlanner = undefined
    await expect(el('btn-send')).toBeVisible()
    await expect(el('turn-usage')).toBeVisible()
    await expect.poll(async () => (await boot()).activeSnapshot?.receipt?.stopReason).toBe('stop')
    const routed = server.requests.slice(begin)
    const wire = JSON.stringify(routed.at(-1)?.body)
    expect(routed.map(r => r.model)).toEqual(['gpt-5.4', 'deepseek-v4.1', 'deepseek-v4.1'])
    for (const { body } of routed.slice(1)) {
      expect(JSON.stringify(body)).not.toContain('<global_memory>')
      expect(JSON.stringify(body)).not.toContain('汇报时使用简明中文')
      expect(body.tools).toEqual([expect.objectContaining({ function: expect.objectContaining({ name: 'read' }) })])
    }
    console.log('链接和原路径共用同一项目，链接改指后仍在原目录。规划中暂停记忆，两次执行均只读且不再注入全局偏好')
    expect(wire).toContain('导出时金额保留两位小数，按四舍五入处理。')
    await expect(page.getByText('按四舍五入保留两位小数。', { exact: true })).toBeVisible()
    const billed = (await boot()).activeSnapshot!.receipt!
    expect(billed.calls.map(c => c.kind)).toEqual(['architect_plan', 'assistant', 'assistant'])
    expect(billed.calls.every(c => c.usage.totalTokens > 0)).toBe(true)
    await expect(el('historical-usage').filter({ hasText: '已停止' })).toHaveCount(1)
    await expect(el('historical-usage').locator('summary').filter({ hasText: 'deepseek-v4.1-flash' })).toHaveCount(1)
    const meter = el('turn-usage')
    const summary = meter.locator('summary')
    const totals = billed.calls.reduce((sum, { usage: u }) => ({
      input: sum.input + u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens,
      output: sum.output + u.outputTokens,
      cached: sum.cached + u.cacheReadTokens,
      reported: sum.reported + u.totalTokens,
    }), { input: 0, output: 0, cached: 0, reported: 0 })
    expect(totals).toEqual({ input: 1172, output: 137, cached: 410, reported: 1309 })
    expect(billed.calls[2]!.usage).toMatchObject({ inputTokens: 200, cacheReadTokens: 410, outputTokens: 55, totalTokens: 665 })
    console.log('Chat Completions 输入 610 含缓存 410，输出 55。计入规划和两次执行后共 1309 Token。')
    await expect(summary).toContainText(totals.reported.toLocaleString() + ' Token')
    await summary.click()
    await expect(meter).toContainText('输入 ' + totals.input.toLocaleString())
    await expect(meter).toContainText('输出 ' + totals.output.toLocaleString())
    await expect(meter).toContainText('缓存命中 ' + totals.cached.toLocaleString())
    await expect(meter.getByText('read', { exact: true })).toBeVisible()
    await expect(el('turn-usage')).toContainText('规划')
    await expect(el('turn-usage')).toContainText('只读')
    await expect(el('turn-usage')).not.toContainText('%')
    await expect.poll(() => meter.evaluate(el => {
      const bottom = el.closest('[data-testid="timeline-scroll"]')!.getBoundingClientRect().bottom
      return el.getBoundingClientRect().bottom <= bottom + 1 && el.scrollWidth <= el.clientWidth + 1
    })).toBe(true)
    await meter.evaluate(async el => {
      await Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished))
    })
    await shot('03-delegation')
    expect((await boot()).settings.globalMemoryMode).toBe('off')
    if (!prod) {
      await page.evaluate(() => window.yituoWork.debugCrashWorker?.())
      await expect(el('worker-notice')).toContainText('已恢复')
      expect(await send('你好')).not.toContain('<global_memory>')
    }
    await el('thread-item-' + first).hover()
    await el('archive-thread-' + first).click()
    await expect(el('thread-item-' + first)).toHaveCount(0)
    const usage = (await boot()).activeSnapshot!.receipt!.calls.map(c => c.usage)
    expect(usage.length).toBeGreaterThan(0)
    await app.close()
    const beforeRestart = server.requests.length
    if (previous && process.platform === 'darwin') {
      renameSync(join(home, '易拓·Work.app'), join(home, 'previous.app'))
      current = installMac(executablePath!)
    }
    if (previous) console.log('Reopening the same profile with', manifest.version)
    const connectionFile = join(directory, 'secrets.json')
    const savedConnections = readFileSync(connectionFile)
    await launch()
    try {
      await expect(el('btn-model-trigger')).toContainText('主导协作')
    } catch (error) {
      await shot('04-reopen-failed')
      if (await page.getByText('正在读取连接').isVisible()) {
        await expect(page.getByRole('status')).toContainText('系统授权')
        expect(await app.evaluate(({ app }) => app.getVersion())).toBe(manifest.version)
        await expect(page.evaluate(() => window.yituoWork.backupConnections())).rejects.toThrow('正在读取连接')
        await expect(page.evaluate(() => window.yituoWork.logout())).rejects.toThrow('正在读取连接')
        expect(readFileSync(connectionFile)).toEqual(savedConnections)
        console.log('Storage pending. Window responsive. Backup and logout blocked. Original unchanged.')
        if (previous && process.env.GITHUB_ACTIONS === 'true') {
          try {
            await page.reload()
            await expect(page.getByRole('status')).toContainText('系统授权', { timeout: 5000 })
            expect(readFileSync(connectionFile).equals(savedConnections)).toBe(true)
            await shot('04-wait-after-reload')
            console.log('Storage wait survives reload. Connection unchanged.')
          } finally {
            app.process().kill('SIGKILL')
          }
          console.log('Stopped the isolated test instance. Resume unverified.')
          throw new Error('系统仍在等待读取连接，未验证跨版本接续')
        }
      }
      throw error
    }
    expect(readFileSync(connectionFile)).toEqual(savedConnections)
    const reopened = await boot()
    if (prod) expect(reopened.version).toBe(manifest.version)
    expect(reopened.activeThreadId).toBe(third)
    expect(reopened.tokens.map(t => t.id)).toEqual(start.tokens.map(t => t.id))
    expect(reopened.settings.globalMemoryMode).toBe('off')
    expect(reopened.activeSnapshot?.receipt?.calls.map(c => c.usage)).toEqual(usage)
    expect(server.requests).toHaveLength(beforeRestart)
    expect(await send('你好')).not.toContain('<global_memory>')
    if (previous) console.log('Saved connection and thread resumed after upgrade', start.version, 'to', reopened.version)
    await expect(el('thread-item-' + first)).toHaveCount(0)
    await el('toggle-archive').click()
    await expect(el('restore-thread-' + first)).toBeVisible()
    await shot('09-archive')
    await el('restore-thread-' + first).click()
    await expect(el('thread-item-' + first)).toHaveAttribute('data-active', 'true')
    await expect(el('btn-model-trigger')).toContainText('claude-sonnet-4-6')
    await el('btn-toggle-memory').click()
    await expect(el('working-memory-card')).toContainText('保留原有四舍五入逻辑')
    await expect(el('memory-mode')).toHaveValue('off')
    await expect(el('global-memory-item')).toHaveCount(3)
    await expect(el('working-memory-card')).toContainText('核实运费尾差')
    await el('composer-input').fill('原对话的草稿')
    const beforeHandoff = await boot()
    const requestCount = server.requests.length
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async (text: string) => { document.body.dataset.copied = text },
      } })
    })
    await el('task-copy').click()
    await expect(el('task-copy')).toContainText('已复制')
    const copied = await page.evaluate(() => document.body.dataset.copied!)
    expect(copied).toContain('核实运费尾差')
    expect(copied).not.toMatch(/简明中文|青蓝色|内部日志|禁止覆盖/)
    await shot('17-current-task')
    await el('task-handoff').click()
    await expect(el('composer-input')).toHaveValue(copied)
    await expect(el('right-panel')).toHaveCount(0)
    const draft = await boot()
    expect(draft.activeThreadId).not.toBe(first)
    expect(draft.activeSnapshot?.thread.projectId).toBe(beforeHandoff.activeSnapshot?.thread.projectId)
    expect(draft.threads).toHaveLength(beforeHandoff.threads.length + 1)
    expect(draft.activeSnapshot?.entries.filter(e => e.type === 'message')).toHaveLength(0)
    await shot('18-handoff-draft')
    await select(first)
    await expect(el('composer-input')).toHaveValue('原对话的草稿')
    await select(draft.activeThreadId!)
    await expect(el('composer-input')).toHaveValue(copied)
    expect(server.requests).toHaveLength(requestCount)
    await page.evaluate(() => Reflect.deleteProperty(navigator, 'clipboard'))
    await el('btn-new-thread').click()
    await expect(el('starters')).toBeVisible()
    expect((await boot()).activeSnapshot?.thread.projectId).toBe(start.projects[0]?.id)
    for (let n = 0; n < 2; n++) {
      const previous = (await boot()).activeThreadId
      await el('btn-new-thread').click()
      await expect.poll(async () => (await boot()).activeThreadId).not.toBe(previous)
    }
    await el('thread-search').fill('src/app')
    await expect(el('thread-item-' + first)).toHaveCount(1)
    await expect(el('thread-item-' + other)).toHaveCount(0)
    await el('thread-search').fill('claude')
    await expect(el('thread-item-' + other)).toHaveCount(1)
    await el('thread-search').clear()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(390, 680))
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(390)
    await expect(el('sidebar')).toHaveCount(0)
    await expect.poll(overlayMetrics).toEqual({ outside: 0, overlap: false, overflow: 0 })
    await shot('04-narrow')
    await el('btn-model-trigger').click()
    await expect(el('model-opt-gpt-5.4')).toBeVisible()
    await shot('05-model-menu')
    await page.keyboard.press('Escape')
    await el('btn-toggle-memory').click()
    await expect(el('memory-mode')).toBeVisible()
    await shot('06-narrow-memory')
    await el('right-panel').getByRole('button', { name: '收起审阅栏' }).click()
    await el('btn-toggle-sidebar').click()
    await el('btn-open-settings').click()
    await el('theme-opt-dark').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await shot('07-narrow-settings')
    await page.keyboard.press('Escape')
    await el('btn-collapse-sidebar').click()
    await el('composer-input').fill('检查很长的输入'.repeat(100))
    await expect.poll(overlayMetrics).toEqual({ outside: 0, overlap: false, overflow: 0 })
    await shot('08-narrow-dark')
    expect(readFileSync(join(directory, 'workbench-state.json'), 'utf8')).not.toContain(fakeKey)
    expect(readFileSync(join(directory, 'global-memory.json'), 'utf8')).not.toContain('暂停期间不收录')
    expect(errors).toEqual([])
    const record = join(directory, 'sessions', first + '.jsonl')
    const saved = readFileSync(record, 'utf8')
    const countAtExit = server.requests.length
    await app.close()
    writeFileSync(join(directory, 'workbench-state.json'), '{"version":1,"threads":[')
    await launch()
    await expect(el('composer-input')).toBeVisible()
    const recovery = await boot()
    expect(recovery.settings.approvalMode).toBe('ask-write-and-bash')
    expect(recovery.settings.globalMemoryMode).toBe('off')
    expect(recovery.activeSnapshot?.entries).toHaveLength(0)
    expect(recovery.archivedThreads.map(t => t.id).sort()).toEqual([first, other, third].sort())
    expect(recovery.projects.find(p => p.id === recovery.activeSnapshot?.thread.projectId)?.path).toBe(cwd)
    await expect(page.getByRole('alert').filter({ hasText: '请查看归档' })).toBeVisible()
    await el('toggle-archive').click()
    await expect(el('restore-thread-' + first)).toBeVisible()
    await shot('11-index-recovery')
    await page.getByLabel('关闭恢复提示').click()
    await el('restore-thread-' + first).click()
    await expect(el('thread-item-' + first)).toHaveAttribute('data-active', 'true')
    const restored = await boot()
    expect(restored.activeSnapshot?.workingMemory.goal).toBe('保留原有四舍五入逻辑')
    expect(restored.activeSnapshot?.thread.title).toContain('src/app.ts')
    expect(restored.projects.find(p => p.id === restored.activeSnapshot?.thread.projectId)?.path).toBe(cwd)
    expect(restored.globalMemories).toHaveLength(3)
    expect(readFileSync(record, 'utf8')).toBe(saved)
    expect(server.requests).toHaveLength(countAtExit)
    const blockedSave = join(directory, 'workbench-state.json.tmp')
    mkdirSync(blockedSave)
    const changed = await page.evaluate(() => window.yituoWork.updateSettings({
      globalMemoryMode: 'auto', approvalMode: 'auto-all',
    }).then(() => true, () => false))
    rmSync(blockedSave, { recursive: true })
    expect(changed).toBe(false)
    expect((await boot()).settings.globalMemoryMode).toBe('off')
    expect(JSON.parse(readFileSync(join(directory, 'global-memory.json'), 'utf8')).mode).toBe('off')
    expect(await send('恢复后核对任务')).not.toContain('<global_memory>')
    expect(errors).toEqual([])
    await el('btn-new-thread').click()
    await expect(el('starters')).toBeVisible()
    const invalid = '{"version":1,"mode":"auto","items":[{"content":"无效数据不可用"'
    const memoryFile = join(directory, 'global-memory.json')
    if (prod) {
      await app.close()
      writeFileSync(memoryFile, invalid)
      await launch()
      await expect(el('composer-input')).toBeVisible()
    } else {
      writeFileSync(memoryFile, invalid)
      await page.evaluate(() => window.yituoWork.debugCrashWorker?.())
      await expect(el('worker-notice')).toContainText('已恢复')
    }
    await el('btn-toggle-memory').click()
    await expect(el('right-panel')).toContainText('已保留原文件')
    await expect(el('memory-mode')).toBeDisabled()
    await expect(el('input-global-memory')).toBeDisabled()
    await el('btn-open-settings').click()
    await expect(el('select-memory-mode')).toBeDisabled()
    await expect(el('select-approval-mode')).toBeEnabled()
    await page.keyboard.press('Escape')
    expect(await page.evaluate(() => window.yituoWork.updateSettings({ globalMemoryMode: 'auto' })
      .then(() => true, () => false))).toBe(false)
    expect((await boot()).settings.globalMemoryMode).toBe('off')
    expect(JSON.parse(readFileSync(join(directory, 'workbench-state.json'), 'utf8')).settings.globalMemoryMode).toBe('off')
    await el('working-goal-edit').click()
    await el('memory-editor').fill('会话目标仍然可以单独修改')
    await el('memory-save').click()
    await expect(el('working-memory-card')).toContainText('会话目标仍然可以单独修改')
    await shot('10-memory-recovery')
    await el('right-panel').getByRole('button', { name: '收起审阅栏' }).click()
    const afterDamage = await send('继续当前目标')
    expect(afterDamage).toContain('会话目标仍然可以单独修改')
    expect(afterDamage).not.toContain('无效数据不可用')
    expect(readFileSync(memoryFile, 'utf8')).toBe(invalid)
    expect(errors).toEqual([])
  } finally {
    unblock?.()
    await app?.close()
    await server.stop()
    rmSync(home, { recursive: true, force: true })
  }
})
