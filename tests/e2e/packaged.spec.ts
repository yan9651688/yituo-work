import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { runInBackground } from './background'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const PACKAGED_EXE =
  process.env.YITUO_WORK_PACKAGED_EXE ||
  join(ROOT, 'release', 'mac-arm64', '易拓·Work.app', 'Contents', 'MacOS', '易拓·Work')

test('打包版 macOS .app 在隔离目录零启动、utilityProcess 正常且零调试后门', async () => {
  test.skip(!existsSync(PACKAGED_EXE), '请先执行 bun run dist:mac 生成打包产物')

  const isolatedUserData = mkdtempSync(join(tmpdir(), 'yituo-work-packaged-'))
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  let app: ElectronApplication | undefined

  try {
    app = await electron.launch({
      executablePath: PACKAGED_EXE,
      args: [`--user-data-dir=${isolatedUserData}`],
    })

    const page = await app.firstWindow()
    await runInBackground(app)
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
