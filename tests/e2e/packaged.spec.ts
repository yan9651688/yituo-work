import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { runInBackground } from './background'
import { packagedExecutable } from './packaged-executable'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import manifest from '../../package.json' with { type: 'json' }
import { MockYituoDesktopServer } from '../../dev/mock-gateway'

const ROOT = resolve(import.meta.dirname, '../..')

test('同一签名下可以读回旧版同步加密的测试连接，原文件保持不变', async () => {
  const executablePath = packagedExecutable()
  const home = mkdtempSync(join(tmpdir(), 'work-legacy-'))
  const file = join(home, 'secrets.json')
  const synthetic = 'sk-e2e-mixed-legacy'
  const server = new MockYituoDesktopServer(synthetic)
  const origin = await server.start()
  const launch = () => electron.launch({ executablePath, args: ['--user-data-dir=' + home] })
  let app: ElectronApplication | undefined
  try {
    app = await launch()
    const initial = await app.firstWindow()
    await runInBackground(app)
    await expect(initial.getByTestId('btn-toggle-byok')).toBeVisible()
    await initial.evaluate(() => window.yituoWork.quitWhileReading())
    await expect(initial.getByTestId('btn-toggle-byok')).toBeVisible()
    const legacy = await app.evaluate(({ safeStorage }, entries) => {
      return JSON.stringify(Object.fromEntries(Object.entries(entries).map(([name, text]) =>
        [name, safeStorage.encryptString(text).toString('base64')])))
    }, {
      'auth:key': synthetic,
      'auth:base_url': origin + '/v1',
      'auth:group': 'byok',
      'auth:user': JSON.stringify({ id: 0, username: 'local', display_name: '兼容测试' }),
    })
    expect(legacy).not.toContain(synthetic)
    await app.close()
    writeFileSync(file, legacy, { mode: 0o600 })
    app = await launch()
    const page = await app.firstWindow()
    await runInBackground(app)
    await expect(page.getByTestId('composer-input')).toBeVisible()
    const data = await page.evaluate(() => window.yituoWork.bootstrap())
    expect(data.auth.phase).toBe('authenticated')
    expect(data.models).toHaveLength(4)
    expect(JSON.stringify(data)).not.toContain(synthetic)
    await page.getByTestId('composer-input').fill('你好')
    await page.getByTestId('btn-send').click()
    await expect.poll(() => server.requests.length).toBeGreaterThan(0)
    await expect(page.getByTestId('turn-usage')).toBeVisible()
    expect(readFileSync(file, 'utf8')).toBe(legacy)
  } finally {
    await app?.close()
    await server.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('打包版在隔离目录启动，检查初始会话、资源和进程隔离', async () => {
  const executablePath = packagedExecutable()
  const isolatedUserData = mkdtempSync(join(tmpdir(), 'yituo-work-packaged-'))
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  let app: ElectronApplication | undefined

  try {
    app = await electron.launch({
      executablePath,
      args: [`--user-data-dir=${isolatedUserData}`],
    })

    const page = await app.firstWindow()
    await runInBackground(app)
    expect(await app.evaluate(({ app }) => app.getVersion())).toBe(manifest.version)
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await page.waitForLoadState('domcontentloaded')

    // 1. 登录页完整渲染（含 BrandMark，说明主进程、preload 与 app.asar 内 utilityProcess 全部冷启动成功）
    await expect(page.getByTestId('btn-login-yituo')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('btn-register-yituo')).toBeVisible()
    await expect(page.locator('svg[aria-label="易拓·Work"]').first()).toBeVisible()

    // 2. 验证严格安全沙箱边界、零 Node/调试后门暴露，以及 extraResources/pets 110 只桌宠与 yituo-pet:// 精灵图可读
    const sandboxInfo = await page.evaluate(async () => {
      const boot = await window.yituoWork.bootstrap()
      const firstPet = boot.pets[0]
      const res = firstPet ? await fetch(firstPet.spriteUrl) : null
      const blob = res && res.ok ? await res.blob() : null
      return {
        nodeRequire: typeof (globalThis as Record<string, unknown>).require,
        nodeProcess: typeof (globalThis as Record<string, unknown>).process,
        isDev: boot.isDev,
        appId: boot.appId,
        appName: boot.appName,
        authPhase: boot.auth.phase,
        hasDefaultThread: Boolean(boot.activeThreadId && boot.activeSnapshot),
        defaultThreadTitle: boot.activeSnapshot?.thread.title ?? '',
        hasForbiddenTerm: document.body.innerText.includes('线程'),
        petsCount: boot.pets.length,
        firstPetId: firstPet?.id ?? '',
        firstPetSpriteUrl: firstPet?.spriteUrl ?? '',
        spriteFetchOk: Boolean(res?.ok),
        spriteBytes: blob?.size ?? 0,
      }
    })
    expect(sandboxInfo.nodeRequire).toBe('undefined')
    expect(sandboxInfo.nodeProcess).toBe('undefined')
    expect(sandboxInfo.isDev).toBe(false)
    expect(sandboxInfo.appId).toBe('yituo-work')
    expect(sandboxInfo.appName).toBe('易拓·Work')
    expect(sandboxInfo.authPhase).toBe('idle')
    expect(sandboxInfo.hasDefaultThread).toBe(true)
    expect(sandboxInfo.defaultThreadTitle).toBe('新会话')
    expect(sandboxInfo.hasForbiddenTerm).toBe(false)
    expect(sandboxInfo.petsCount).toBeGreaterThanOrEqual(110)
    expect(sandboxInfo.firstPetId).toBe('guga')
    expect(sandboxInfo.firstPetSpriteUrl).toMatch(/^yituo-pet:\/\/asset\/guga\//)
    expect(sandboxInfo.spriteFetchOk).toBe(true)
    expect(sandboxInfo.spriteBytes).toBeGreaterThan(10_000)

    // 3. 验证打包版中 debug:* 调试通道已彻底关闭
    const debugBlocked = await page.evaluate(async () => {
      try {
        await window.yituoWork.debugCrashWorker?.()
        return false
      } catch {
        return true
      }
    })
    expect(debugBlocked).toBe(true)

    await page.screenshot({ path: join(ROOT, 'test-results', 'packaged-launch.png') })
    expect(pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  } finally {
    if (app) await app.close()
    rmSync(isolatedUserData, { recursive: true, force: true })
  }
})

test('连接配置损坏时保留原件，重试读取后进入登录页', async () => {
  const executablePath = packagedExecutable()
  const home = mkdtempSync(join(tmpdir(), 'work-unreadable-'))
  const file = join(home, 'secrets.json')
  const errors: string[] = []
  let app: ElectronApplication | undefined
  try {
    writeFileSync(file, '{')
    app = await electron.launch({ executablePath, args: ['--user-data-dir=' + home] })
    const page = await app.firstWindow()
    await runInBackground(app)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', msg => { if (['warning', 'error'].includes(msg.type())) errors.push(msg.text()) })
    const notice = page.getByRole('alert')
    const retry = page.getByRole('button', { name: '重试读取' })
    await expect(notice).toHaveText('连接未读出，原配置已保留')
    await expect(page.getByTestId('btn-toggle-byok')).toHaveCount(0)
    await page.screenshot({ path: join(ROOT, 'test-results', 'connections-recover.png') })
    await retry.click()
    await expect(notice).toContainText('恢复配置备份')
    await page.getByRole('button', { name: '备份重连' }).click()
    await page.getByRole('button', { name: '取消' }).click()
    expect(readFileSync(file, 'utf8')).toBe('{')
    writeFileSync(file, '{}')
    await retry.click()
    await expect(page.getByTestId('btn-login-yituo')).toBeVisible()
    await expect(notice).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    if (app) await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('仅明确确认后备份损坏的连接，保留会话目录和原始内容', async () => {
  const executablePath = packagedExecutable()
  const home = mkdtempSync(join(tmpdir(), 'work-preserve-'))
  const file = join(home, 'secrets.json')
  const saved = join(home, 'sample.jsonl')
  let app: ElectronApplication | undefined
  try {
    writeFileSync(file, '{')
    writeFileSync(saved, 'history')
    app = await electron.launch({ executablePath, args: ['--user-data-dir=' + home] })
    const page = await app.firstWindow()
    await runInBackground(app)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await expect(button('备份重连')).toHaveCount(0)
    await button('重试读取').click()
    await button('备份重连').click()
    await expect(page.getByRole('alert')).toContainText('重新登录')
    await page.screenshot({ path: join(ROOT, 'test-results', 'connections-backup.png') })
    expect(readFileSync(file, 'utf8')).toBe('{')
    await button('确认备份').click()
    await expect(page.getByTestId('btn-login-yituo')).toBeVisible()
    const backups = readdirSync(home).filter(name => name.startsWith('connection-backup-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(home, backups[0]!, 'secrets.json'), 'utf8')).toBe('{')
    expect(existsSync(file)).toBe(false)
    expect(readFileSync(saved, 'utf8')).toBe('history')
  } finally {
    if (app) await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})
