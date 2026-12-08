/**
 * 实验 E5：使用 Playwright 对 2 套增量控件并排原型产出浅色 & 深色真实截图，
 * 并检测零控制台报错、零横向溢出、可交互切换正常。
 */

import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

async function capture(pageUrl: string, name: string, outDir: string): Promise<void> {
  const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch())
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })

    await page.goto(pageUrl, { waitUntil: 'networkidle' })
    const lightOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    await page.screenshot({ path: join(outDir, `${name}-light.png`), fullPage: false })

    await page.click('[data-set-theme="dark"]')
    await page.waitForTimeout(220)
    const darkOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    await page.screenshot({ path: join(outDir, `${name}-dark.png`), fullPage: false })

    if (errors.length > 0 || lightOverflow || darkOverflow) {
      throw new Error(`${name} 检查未通过: errors=${errors.join('; ')}, overflow=${lightOverflow}/${darkOverflow}`)
    }
    console.log(`[E5] PASS ${name} (light & dark, zero errors, zero overflow)`)
  } finally {
    await browser.close()
  }
}

async function main(): Promise<void> {
  const root = resolve(import.meta.dirname, '..')
  const protoDir = join(root, 'design', 'prototypes')
  const outDir = join(protoDir, 'screenshots')
  mkdirSync(outDir, { recursive: true })

  await capture(`file://${join(protoDir, 'model-switcher-compare.html')}`, 'model-switcher-compare', outDir)
  await capture(`file://${join(protoDir, 'memory-panel-compare.html')}`, 'memory-panel-compare', outDir)
}

void main()
