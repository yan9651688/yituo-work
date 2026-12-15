import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { MockYituoDesktopServer } from '../../dev/mock-gateway'
import { runInBackground } from './background'
import { historyGoal, historyId, seedHistory } from './history'
import { measureScroll } from './scroll'

const root = resolve(import.meta.dirname, '../..')
const executablePath = process.env.YITUO_WORK_PACKAGED_EXE ??
  join(root, 'release', 'mac-arm64', '易拓·Work.app', 'Contents', 'MacOS', '易拓·Work')

test('打包版打开 52 轮对话、300 行变更，压缩、切换同名连接并移除', async () => {
  test.skip(!existsSync(executablePath), '请先打包应用')
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'work-history-')))
  const shots = join(root, 'test-results', 'continuity')
  const first = new MockYituoDesktopServer()
  const second = new MockYituoDesktopServer()
  const errors: string[] = []
  let app: ElectronApplication | undefined
  try {
    const primary = await first.start()
    const extra = await second.start()
    mkdirSync(shots, { recursive: true })
    seedHistory(home, join(home, 'workspace'))
    const file = join(home, 'sessions', historyId + '.jsonl')
    const original = readFileSync(file, 'utf8')
    app = await electron.launch({ executablePath, args: ['--user-data-dir=' + home] })
    const page = await app.firstWindow()
    await runInBackground(app)
    page.on('console', msg => { if (['error', 'warning'].includes(msg.type())) errors.push(msg.text()) })
    page.on('pageerror', err => errors.push(err.message))
    const el = (id: string) => page.getByTestId(id)
    const state = () => page.evaluate(async () => (await window.yituoWork.bootstrap()).activeSnapshot!)
    const shot = (name: string) => page.screenshot({ path: join(shots, name + '.png'), scale: 'css' })
    await el('btn-toggle-byok').click()
    await el('input-byok-baseurl').fill(primary + '/v1')
    await el('input-byok-key').fill('sk-e2e-mixed-history')
    await el('btn-submit-byok').click()
    await expect(el('active-thread-title')).toHaveText('结算复核')
    await expect(el('btn-model-trigger')).toContainText('deepseek-v4.1')
    const before = await state()
    expect(before.entries.filter(e => e.type === 'message' && e.message.role === 'user')).toHaveLength(52)
    expect(before.diffs[0]).toMatchObject({ additions: 150, deletions: 150 })
    expect(before.workingMemory.goal).toBe(historyGoal)
    if (!await el('right-panel').count()) await el('btn-toggle-right').click()
    await el('tab-diff').click()
    await expect(el('diff-viewer')).toContainText('src/large-service.ts')
    await measureScroll(page, 'packaged 52-round scroll with 300 changed lines')
    await shot('13-long-history')

    await el('btn-compact').click()
    await expect(el('compaction-progress-card')).toBeVisible()
    await expect(el('compaction-card')).toBeVisible()
    await expect(el('compact-notice')).toHaveText('已压缩')
    await expect(el('compaction-card')).toContainText('压缩估算')
    await el('btn-toggle-compaction-summary').click()
    expect(first.requests.map(r => r.model)).toEqual(['deepseek-v4.1'])
    await expect(el('compaction-summary-panel')).toContainText('已拍板决策')
    await expect(el('compaction-summary-panel')).toContainText('356 Token')
    const entry = (await state()).entries.find(e => e.type === 'compaction')
    expect(entry).toMatchObject({ summarySource: 'llm', summaryModel: 'deepseek-v4.1', summaryTokens: 356 })
    expect(entry!.summarizedCount).toBeGreaterThan(0)
    expect(JSON.stringify(first.requests[0]!.body)).toContain('核对第 1 批结算单')
    await shot('14-summary')
    await el('compaction-archived-toggle').click()
    await expect(el('compaction-archived-entries')).toContainText('核对第 1 批结算单')
    await el('compaction-archived-toggle').click()
    await expect(el('compaction-archived-entries')).toHaveCount(0)
    await el('btn-toggle-compaction-summary').click()
    await el('btn-model-trigger').click()
    await el('model-opt-gpt-5.4').click()
    await expect.poll(async () => (await state()).thread.selection?.modelId).toBe('gpt-5.4')

    const secondId = await page.evaluate(async url => {
      const payload = await window.yituoWork.addManualToken({
        group: 'default', label: '项目专用', apiKey: 'sk-e2e-mixed-second', baseUrl: url + '/v1',
      })
      return payload.tokens.find(t => t.label === '项目专用')!.id
    }, extra)
    await page.reload()
    await el('btn-model-trigger').click()
    await expect(el('model-opt-gpt-5.4')).toHaveCount(2)
    await el('model-opt-gpt-5.4').filter({ hasText: '项目专用' }).click()
    await expect.poll(async () => (await state()).thread.selection?.tokenId).toBe(secondId)
    await el('composer-input').fill('继续复核末批的取整结果')
    await el('btn-send').click()
    await expect.poll(() => second.requests.length).toBe(1)
    await expect(el('btn-send')).toBeVisible()
    expect(second.requests[0]!.model).toBe('gpt-5.4')
    const body = JSON.stringify(second.requests[0]!.body)
    for (const text of [historyGoal, '已拍板决策', '核对第 52 批结算单', '继续复核末批的取整结果']) {
      expect(body).toContain(text)
    }
    expect(body).not.toContain('核对第 1 批结算单')
    expect(first.requests).toHaveLength(1)
    expect(readFileSync(file, 'utf8').startsWith(original)).toBe(true)
    await expect(el('turn-usage')).toContainText('588 Token')
    const receipt = (await state()).receipt!
    expect(receipt.calls).toHaveLength(1)
    expect(receipt.calls[0]!.usage).toMatchObject({
      inputTokens: 180, cacheReadTokens: 340, outputTokens: 68, totalTokens: 588,
    })
    await page.evaluate(id => window.yituoWork.removeManualToken(id), secondId)
    await page.reload()
    await expect(el('btn-model-trigger')).toContainText('选择模型')
    await el('composer-input').fill('等待手动选模')
    await expect(el('btn-send')).toBeDisabled()
    await shot('15-removed-connection')
    await el('btn-model-trigger').click()
    await el('model-opt-gpt-5.4').click()
    await expect(el('btn-send')).toBeEnabled()
    await expect(el('composer-input')).toHaveValue('等待手动选模')
    expect(first.requests).toHaveLength(1)
    expect(second.requests).toHaveLength(1)
    expect(errors).toEqual([])
    console.log('压缩 1 次，选定连接接续 1 次。输入 520 含缓存 340，输出 68。原文可读，移除后未改发同名模型。无渲染错误和警告。')
  } finally {
    await app?.close()
    await first.stop()
    await second.stop()
    rmSync(home, { recursive: true, force: true })
  }
})
