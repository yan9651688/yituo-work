import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { MockYituoDesktopServer } from '../../dev/mock-gateway'
import { runInBackground } from './background'
import { historyId, seedHistory } from './history'

const root = resolve(import.meta.dirname, '../..')
const executablePath = process.env.YITUO_WORK_PACKAGED_EXE
const model = 'claude-sonnet-4-6'
const label = '官 Key 测试'

for (const remove of [false, true]) {
  test('同名 Claude 连接保存、精估与' + (remove ? '移除后本地摘要' : '指定连接摘要'), async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'work-connection-')))
    const shots = join(root, 'test-results', 'continuity')
    const first = new MockYituoDesktopServer()
    const second = new MockYituoDesktopServer()
    const errors: string[] = []
    let app: ElectronApplication | undefined
    try {
      const primary = await first.start()
      const extra = await second.start()
      mkdirSync(shots, { recursive: true })
      seedHistory(executablePath ? home : join(home, '.yituo-work-data'), join(home, 'workspace'))
      app = await electron.launch(executablePath ? { executablePath, args: ['--user-data-dir=' + home] } : {
        args: [join(root, 'out', 'main', 'index.js')],
        env: { ...process.env, YITUO_WORK_DEV: '1', YITUO_WORK_TEST_HOME: home,
          YITUO_WORK_ORIGIN: primary, YITUO_WORK_NO_EXTERNAL_OPEN: '1' },
      })
      const page = await app.firstWindow()
      await runInBackground(app)
      page.on('console', msg => { if (['error', 'warning'].includes(msg.type())) errors.push(msg.text()) })
      page.on('pageerror', err => errors.push(err.message))
      const el = (id: string) => page.getByTestId(id)
      const boot = () => page.evaluate(() => window.yituoWork.bootstrap())
      const open = async () => {
        await el('btn-open-settings').click()
        await el('settings-tab-general').click()
      }
      const close = () => page.getByRole('button', { name: '关闭', exact: true }).click()
      await el('btn-toggle-byok').click()
      await el('input-byok-baseurl').fill(primary + '/v1')
      await el('input-byok-key').fill('sk-e2e-mixed-history')
      await el('btn-submit-byok').click()
      await expect(el('active-thread-title')).toHaveText('结算复核')
      const chosen = await page.evaluate(async ({ extra, label }) => {
        const data = await window.yituoWork.addManualToken({
          group: 'default', label, apiKey: 'sk-e2e-mixed-second', baseUrl: extra + '/v1',
        })
        return data.tokens.find(t => t.label === label)!.id
      }, { extra, label })
      await page.reload()
      await open()
      const helper = el('select-helper-model')
      const brain = el('select-brain-model')
      const option = { label: model + ' · ' + label }
      const value = chosen + '::' + model
      await expect(helper.locator('option').filter({ hasText: model })).toHaveCount(2)
      await helper.selectOption(option)
      await expect(helper).toBeEnabled()
      await expect(helper).toHaveValue(value)
      await el('settings-tab-tokens').click()
      await brain.selectOption(option)
      await expect(brain).toBeEnabled()
      await expect(brain).toHaveValue(value)
      await close()
      await page.reload()
      await open()
      await expect(helper).toHaveValue(value)
      const active = await boot()
      expect(active.helperModel?.tokenId).toBe(chosen)
      expect(active.poolTopology.brain?.tokenId).toBe(chosen)
      expect(active.settings).toMatchObject({ preferredBrainTokenId: chosen, helperTokenId: chosen })
      if (!remove) await page.screenshot({ path: join(shots, 'connections.png'), scale: 'css' })
      await close()
      await el('composer-input').fill('核对结算金额')
      await expect(el('btn-cost-estimate')).toBeVisible()
      await el('btn-cost-estimate').click()
      await expect(el('btn-refine-cost')).toContainText(label)
      await el('btn-refine-cost').click()
      await expect(el('btn-cost-estimate')).toContainText('精估')
      await el('btn-cost-estimate').click()
      expect(first.requests).toHaveLength(0)
      expect(second.requests.map(r => r.model)).toEqual([model])
      expect(second.requests[0]!.body).toMatchObject({ max_tokens: 120, thinking: { type: 'disabled' } })
      await page.evaluate(threadId => window.yituoWork.switchModel({
        threadId, modelId: 'deepseek-v4.1', tokenId: 'primary', thinkingLevel: 'off', routingMode: 'auto',
      }), historyId)
      if (remove) {
        await page.evaluate(id => window.yituoWork.removeManualToken(id), chosen)
        await page.reload()
        await open()
        await expect(helper.locator('option:checked')).toContainText('连接不可用')
        await el('settings-tab-tokens').click()
        await expect(brain.locator('option:checked')).toContainText('连接不可用')
        await close()
        expect((await boot()).helperModel).toBeFalsy()
        await expect(page.evaluate(({ threadId, model, chosen }) => window.yituoWork.estimateTurnCost({
          threadId, modelId: 'deepseek-v4.1', tokenId: 'primary', draftText: '核对结算金额', useCheapModel: true,
          helper: { modelId: model, tokenId: chosen },
        }), { threadId: historyId, model, chosen })).rejects.toThrow('辅助连接已变化')
        await el('composer-input').fill('继续核对')
        await el('btn-cost-estimate').click()
        await expect(el('cost-popover')).toBeVisible()
        await expect(el('btn-refine-cost')).toHaveCount(0)
        await el('btn-cost-estimate').click()
      } else {
        await page.reload()
      }
      await el('btn-compact').click()
      await expect(el('compact-notice')).toHaveText(remove ? '已用本地摘要' : '已压缩')
      await expect(el('compaction-card')).toBeVisible()
      expect(first.requests).toHaveLength(0)
      expect(second.requests.map(r => r.model)).toEqual(remove ? [model] : [model, model])
      if (remove) {
        await open()
        await helper.selectOption('')
        await expect(helper).toBeEnabled()
        expect((await boot()).settings.helperTokenId).toBe('')
        await close()
      }
      expect(errors).toEqual([])
    } finally {
      await app?.close()
      await first.stop()
      await second.stop()
      rmSync(home, { recursive: true, force: true })
    }
  })
}
