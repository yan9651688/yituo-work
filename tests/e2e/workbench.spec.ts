import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { runInBackground } from './background'
import { seedHistory, historyId } from './history'
import { measureScroll } from './scroll'
import { MockYituoDesktopServer } from '../../dev/mock-gateway'

const ROOT = resolve(import.meta.dirname, '../..')
const SHOT_DIR = join(ROOT, 'test-results', 'e2e-screenshots')

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

/** 生成合法的彩色 PNG 图像（用于验证剪贴板贴图、yituo-att:// 缩略图与大图灯箱） */
function createSamplePng(width = 96, height = 64): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride
    raw[rowStart] = 0
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3
      raw[px] = Math.round((x / width) * 180 + 40)
      raw[px + 1] = Math.round((y / height) * 150 + 70)
      raw[px + 2] = 220
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** 生成最小合法单页 PDF（含 FlateDecode 文本流，供附件管线真实提取页数与文本） */
function createSamplePdf(text: string): Buffer {
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n(${text.replace(/[()\\]/g, '')}) Tj\nET\n`
  const compressed = deflateSync(Buffer.from(streamContent, 'latin1'))
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets: number[] = [0]

  const pushObj = (id: number, body: Buffer | string): void => {
    offsets[id] = Buffer.concat(parts).length
    parts.push(Buffer.from(`${id} 0 obj\n`, 'latin1'))
    parts.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body)
    parts.push(Buffer.from('\nendobj\n', 'latin1'))
  }

  pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>')
  pushObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  pushObj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>')
  pushObj(
    4,
    Buffer.concat([
      Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  )
  pushObj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')

  const xrefPos = Buffer.concat(parts).length
  let xref = `xref\n0 6\n0000000000 65535 f \n`
  for (let i = 1; i <= 5; i++) {
    xref += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  parts.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(parts)
}

function parseCostUsd(label: string): number {
  const m = label.match(/\$([0-9]+(?:\.[0-9]+)?)/)
  return m ? Number(m[1]) : 0
}

test.describe('易拓·Work Electron 全链路端到端验收', () => {
  let mockServer: MockYituoDesktopServer
  let testHome: string
  let electronApp: ElectronApplication
  let page: Page
  const consoleErrors: string[] = []
  const pageErrors: string[] = []

  test.beforeAll(async () => {
    mkdirSync(SHOT_DIR, { recursive: true })
    mockServer = new MockYituoDesktopServer()
    const origin = await mockServer.start()

    testHome = mkdtempSync(join(tmpdir(), 'yituo-work-e2e-'))
    const workspace = join(testHome, 'workspace')
    mkdirSync(join(workspace, 'src'), { recursive: true })
    seedHistory(join(testHome, '.yituo-work-data'), workspace, true)
    writeFileSync(
      join(workspace, 'src', 'app.ts'),
      'export function multiply(a: number, b: number): number {\n  return a * b + 1\n}\n',
      'utf8',
    )
    writeFileSync(
      join(testHome, 'release-notes.md'),
      '# 易拓·Work 附件验收文档\n支持图片、纯文本/代码文件与 PDF 文档提取。\n',
      'utf8',
    )
    writeFileSync(
      join(testHome, 'spec-brief.pdf'),
      createSamplePdf('Yituo Work PDF Attachment Verified'),
    )

    electronApp = await electron.launch({
      args: [join(ROOT, 'out', 'main', 'index.js')],
      env: {
        ...process.env,
        YITUO_WORK_DEV: '1',
        YITUO_WORK_TEST_HOME: testHome,
        YITUO_WORK_ORIGIN: origin,
        YITUO_WORK_NO_EXTERNAL_OPEN: '1',
      },
    })

    page = await electronApp.firstWindow()
    await runInBackground(electronApp)
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await page.waitForLoadState('domcontentloaded')
  })

  test.afterAll(async () => {
    await electronApp?.close()
    await mockServer?.stop()
    if (testHome) rmSync(testHome, { recursive: true, force: true })
  })

  test('零启动登录 → 多令牌扩展 → 单次成本精估 → 跨三厂商接力与 Diff → 崩溃无损恢复 → 50轮长对话与窄宽屏浅深色截图', async () => {
    // 1. 登录态截图 + BrandMark 品牌标识检查 + RFC 8628 设备流登录
    await expect(page.getByTestId('btn-login-yituo')).toBeVisible()
    const authBrandMark = page.locator('svg[aria-label="易拓·Work"]').first()
    await expect(authBrandMark).toBeVisible()
    const authBrandBox = await authBrandMark.boundingBox()
    expect(authBrandBox?.width).toBeGreaterThanOrEqual(30)
    expect(authBrandBox?.height).toBeGreaterThanOrEqual(30)
    await page.screenshot({ path: join(SHOT_DIR, '01-auth-light.png') })

    await page.getByTestId('btn-login-yituo').click()
    await expect(page.getByTestId('auth-user-code')).toHaveText('YT26-WORK')
    await page.screenshot({ path: join(SHOT_DIR, '02-auth-waiting-light.png') })

    // 等待自动轮询授权完成进入三栏主工作台
    await expect(page.getByTestId('composer-input')).toBeVisible({ timeout: 15_000 })

    // 1.5 验证左侧品牌标识、空态右栏默认收起、侧栏一级行与交通灯安全留白、术语统一、隐藏 Root User 占位名、以及主工作台桌宠与 yituo-pet:// 精灵图加载
    const sidebar = page.getByTestId('sidebar')
    await expect(sidebar.locator('svg[aria-label="易拓·Work"]')).toBeVisible()
    await expect(page.getByTestId('right-panel')).toHaveCount(0)
    const collapseSidebarBtn = page.getByTestId('btn-collapse-sidebar')
    await expect(collapseSidebarBtn).toBeVisible()
    const collapseSidebarBox = await collapseSidebarBtn.boundingBox()
    expect(collapseSidebarBox?.x ?? 0).toBeGreaterThanOrEqual(78)
    expect((collapseSidebarBox?.y ?? 999) + (collapseSidebarBox?.height ?? 999)).toBeLessThanOrEqual(45)
    await expect(page.getByTestId('btn-new-thread')).toHaveText('新建会话')
    await expect(page.getByTestId('btn-add-project')).toHaveText('添加工作区')
    await expect(page.getByTestId('active-thread-title')).toHaveText('新会话')

    const bodyTextEmpty = await page.evaluate(() => document.body.innerText)
    expect(bodyTextEmpty).not.toContain('线程')
    expect(bodyTextEmpty).not.toContain('Root User')

    await expect(page.getByTestId('user-avatar')).toBeVisible()
    await expect(page.getByTestId('user-avatar')).toHaveText('W')
    await expect(page.getByTestId('sidebar-account-name')).toHaveText('work-demo')
    await expect(page.getByTestId('sidebar-account-sub')).toHaveText('1 把令牌')
    await expect(page.getByTestId('sidebar-account-sub')).not.toContainText('@work-demo')

    const deskPet = page.getByTestId('desk-pet')
    await expect(deskPet).toBeVisible()
    const initialPetId = await deskPet.getAttribute('data-pet-id')
    expect(initialPetId).toBe('guga')

    const initialSpriteCheck = await page.evaluate(async () => {
      const boot = await window.yituoWork.bootstrap()
      const pet = boot.pets.find((p) => p.id === boot.settings.petId) ?? boot.pets[0]
      const spriteEl = document.querySelector('[data-testid="desk-pet"] .yw-pet-sprite') as HTMLElement | null
      const bgImage = spriteEl ? getComputedStyle(spriteEl).backgroundImage : ''
      const rect = spriteEl?.getBoundingClientRect()
      const res = pet ? await fetch(pet.spriteUrl) : null
      const blob = res && res.ok ? await res.blob() : null
      return {
        petsCount: boot.pets.length,
        spriteUrl: pet?.spriteUrl ?? '',
        bgImage,
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
        ok: Boolean(res?.ok),
        size: blob?.size ?? 0,
      }
    })
    expect(initialSpriteCheck.petsCount).toBe(110)
    expect(initialSpriteCheck.spriteUrl).toMatch(/^yituo-pet:\/\/asset\/guga\//)
    expect(initialSpriteCheck.bgImage).toContain('yituo-pet://')
    expect(initialSpriteCheck.width).toBeGreaterThan(40)
    expect(initialSpriteCheck.height).toBeGreaterThan(40)
    expect(initialSpriteCheck.ok).toBe(true)
    expect(initialSpriteCheck.size).toBeGreaterThan(10_000)

    await page.waitForTimeout(220)
    await page.screenshot({ path: join(SHOT_DIR, '03-empty-1440-light.png') })

    // 验证空态可通过顶栏 btn-toggle-memory 展开「记忆」页签，再点一次收起恢复隐藏（以便后续验证产 Diff 自动展开）
    await page.getByTestId('btn-toggle-memory').click()
    await expect(page.getByTestId('right-panel')).toBeVisible()
    await expect(page.getByTestId('working-memory-card')).toBeVisible()
    await page.getByTestId('btn-toggle-memory').click()
    await expect(page.getByTestId('right-panel')).toHaveCount(0)

    // 2. 设置页：验证自定义显示名称立即生效，检查 110 只桌宠画廊并切换桌宠，再补齐额外 DeepSeek 专组令牌
    await page.getByTestId('btn-open-settings').click()
    await expect(page.getByTestId('settings-modal')).toBeVisible()
    await expect(page.getByTestId('settings-account-name')).toHaveText('work-demo')
    await expect(page.getByTestId('settings-account-sub')).toHaveText('default')
    await expect(page.getByTestId('settings-modal')).not.toContainText('Root User')

    const displayNameInput = page.getByTestId('input-user-display-name')
    await displayNameInput.fill('易拓老颜')
    await displayNameInput.press('Enter')
    await expect(page.getByTestId('settings-account-name')).toHaveText('易拓老颜')
    await expect(page.getByTestId('settings-account-sub')).toHaveText('@work-demo · default')
    await expect(page.getByTestId('sidebar-account-name')).toHaveText('易拓老颜')
    await expect(page.getByTestId('user-avatar')).toHaveText('易')
    await expect(page.getByTestId('sidebar-account-sub')).toHaveText('@work-demo · 1 把令牌')

    await page.getByTestId('settings-tab-pets').click()
    await expect(page.getByTestId('pet-gallery-grid')).toBeVisible()
    await expect(page.locator('[data-testid^="pet-card-"]')).toHaveCount(110)
    // 等待首批可见卡片精灵图完成懒加载，截一张 110 只桌宠画廊浅色实拍图
    await expect(page.getByTestId('pet-card-guga')).toHaveAttribute('data-pet-visible', 'true')
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(SHOT_DIR, '13-settings-pets-light.png') })

    // 搜索并切换至 frieren，验证主界面桌宠立刻切换生效且精灵图正常可读
    await page.getByTestId('input-pet-search').fill('frieren')
    await expect(page.getByTestId('pet-card-frieren')).toBeVisible()
    await page.getByTestId('pet-card-frieren').click()
    await expect(page.getByTestId('pet-card-frieren')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('desk-pet')).toHaveAttribute('data-pet-id', 'frieren')

    const switchedSpriteCheck = await page.evaluate(async () => {
      const boot = await window.yituoWork.bootstrap()
      const pet = boot.pets.find((p) => p.id === 'frieren')
      if (!pet) return { ok: false, size: 0, spriteUrl: '' }
      const res = await fetch(pet.spriteUrl)
      const blob = res.ok ? await res.blob() : null
      return { ok: res.ok, size: blob?.size ?? 0, spriteUrl: pet.spriteUrl }
    })
    expect(switchedSpriteCheck.spriteUrl).toMatch(/^yituo-pet:\/\/asset\/frieren\//)
    expect(switchedSpriteCheck.ok).toBe(true)
    expect(switchedSpriteCheck.size).toBeGreaterThan(10_000)

    await page.getByTestId('settings-tab-tokens').click()
    await page.getByTestId('input-token-label').fill('DeepSeek 专组')
    await page.getByTestId('input-token-group').fill('deepseek-cn')
    await page.getByTestId('input-token-key').fill('sk-ext-deepseek-001')
    await page.getByTestId('btn-submit-token').click()
    await expect(page.locator('[data-testid^="token-row-"]', { hasText: 'DeepSeek 专组' })).toBeVisible()
    await expect(page.getByTestId('brain-router-card')).toContainText('异构协同就绪')
    await page.screenshot({ path: join(SHOT_DIR, '04-settings-tokens-light.png') })
    await page.getByRole('button', { name: '关闭' }).click()

    // 3. 单次成本预估 + 用客户自己令牌调用 deepseek-v4.1-flash 精估
    await page.getByTestId('composer-input').fill('请修复 src/app.ts 的乘法逻辑 bug')
    await expect(page.getByTestId('btn-cost-estimate')).toBeVisible()
    await page.getByTestId('btn-cost-estimate').click()
    await expect(page.getByTestId('cost-popover')).toBeVisible()
    await expect(page.getByTestId('btn-refine-cost')).toContainText('deepseek-v4.1-flash')
    await page.getByTestId('btn-refine-cost').click()
    await expect(page.getByTestId('btn-cost-estimate')).toContainText('精估')
    await page.screenshot({ path: join(SHOT_DIR, '05-cost-estimate-light.png') })
    await page.getByTestId('btn-cost-estimate').click()

    await page.getByTestId('btn-send').click()
    await expect(page.getByTestId('approval-card')).toBeVisible()
    await page.getByRole('button', { name: '允许本次' }).click()
    await expect(page.getByTestId('tool-card-edit')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('right-panel')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('diff-viewer')).toBeVisible()
    const editedDiskContent = readFileSync(join(testHome, 'workspace', 'src', 'app.ts'), 'utf8')
    expect(editedDiskContent).toContain('return a * b')
    expect(editedDiskContent).not.toContain('+ 1')

    // 展开工具卡并截「工具展开 + 实时 Diff 审阅态」
    await page.getByTestId('tool-card-edit').getByRole('button').click()
    await page.screenshot({ path: join(SHOT_DIR, '06-tools-diff-1440-light.png') })

    // 5. 打开方案 1A 模型切换器截图，验证国模归入「其他模型」而非 Codex，切换至 Claude (claude-sonnet-4-6) 并发送第 2 棒
    await page.getByTestId('btn-model-trigger').click()
    const modelPopover = page.getByTestId('model-popover')
    await expect(modelPopover).toBeVisible()
    const otherGroup = modelPopover.locator('div.mb-1', { hasText: '其他模型' })
    const codexGroup = modelPopover.locator('div.mb-1', { hasText: 'Codex' })
    await expect(otherGroup).toBeVisible()
    for (const otherModelId of ['glm-5.3', 'kimi-k3.1-pro', 'qwen4-max']) {
      await expect(otherGroup.getByTestId(`model-opt-${otherModelId}`)).toBeVisible()
      await expect(codexGroup.getByTestId(`model-opt-${otherModelId}`)).toHaveCount(0)
    }
    await page.waitForTimeout(220)
    await page.screenshot({ path: join(SHOT_DIR, '07-model-popover-light.png') })
    await page.getByTestId('model-opt-claude-sonnet-4-6').click()
    await expect(page.getByTestId('handoff-divider').first()).toContainText('claude-sonnet-4-6')

    await page.getByTestId('composer-input').fill('请 Claude 复核刚才 src/app.ts 的修改')
    await page.getByTestId('btn-send').click()
    await expect(page.getByText('Claude 接力复核 src/app.ts 改动无误')).toBeVisible({ timeout: 15_000 })

    const usage = page.getByTestId('turn-usage')
    await expect(usage).toContainText('626 Token')
    await usage.locator('summary').click()
    for (const text of ['输入 562', '输出 64', '缓存命中 240', '写入缓存 12']) await expect(usage).toContainText(text)
    await usage.locator('summary').click()
    console.log('Messages 普通输入 310，读缓存 240，写缓存 12，输出 64。共 626 Token。')

    // 5.5 断言 Claude 助手消息的完整 Markdown 富文本渲染（粗体、行内代码、无序列表、bash 语法高亮代码块与复制状态切换）
    const mdContent = page.getByTestId('md-content').filter({ hasText: 'Claude 接力复核 src/app.ts 改动无误' }).last()
    await expect(mdContent).toBeVisible()
    await expect(mdContent.locator('strong')).toContainText('易拓·Work')
    await expect(mdContent.locator('code.yw-md-inline-code', { hasText: 'src/' })).toBeVisible()
    await expect(mdContent.locator('ul li')).toHaveCount(2)
    const bashCodeBlock = mdContent.locator('[data-testid="md-code-block"][data-lang="bash"]')
    await expect(bashCodeBlock).toBeVisible()
    await expect(bashCodeBlock.locator('.yw-code-lang')).toHaveText('bash')
    await expect(bashCodeBlock.locator('pre code')).toContainText('ls src 2>/dev/null')
    await expect(bashCodeBlock.locator('pre code')).toContainText('node --test')
    const mdRawText = await mdContent.innerText()
    expect(mdRawText).not.toContain('**易拓·Work**')
    expect(mdRawText).not.toContain('```')

    await bashCodeBlock.scrollIntoViewIfNeeded()
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(SHOT_DIR, '16-markdown-codeblock-light.png') })

    const copyCodeBtn = bashCodeBlock.getByTestId('btn-copy-code')
    await expect(copyCodeBtn).toBeVisible()
    await expect(copyCodeBtn).toHaveAttribute('data-copied', 'false')
    await expect(copyCodeBtn).toContainText('复制')
    await copyCodeBtn.click()
    await expect(copyCodeBtn).toHaveAttribute('data-copied', 'true')
    await expect(copyCodeBtn).toContainText('已复制')

    // 6. 切换至 DeepSeek 专组令牌下的 deepseek-v4.1 并执行第 3 棒 bash 终端验证
    await page.getByTestId('btn-model-trigger').click()
    await page.getByTestId('model-opt-deepseek-v4.1').click()
    await expect(page.getByTestId('btn-model-trigger')).toContainText('DeepSeek 专组')
    await page.getByTestId('composer-input').fill('请 DeepSeek 运行验证命令确认')
    await page.getByTestId('btn-send').click()
    await expect(page.getByTestId('approval-card')).toBeVisible()
    await page.getByRole('button', { name: '允许本次' }).click()
    await expect(page.getByTestId('tool-card-bash')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('跨三厂商接力全绿')).toBeVisible({ timeout: 15_000 })

    // 7. 切到右栏「记忆」（方案 2A），检验工作记忆自动记录并新增一条全局记忆
    if ((await page.getByTestId('right-panel').count()) === 0) {
      await page.getByTestId('btn-toggle-memory').click()
    } else {
      await page.getByTestId('tab-memory').click()
    }
    await expect(page.getByTestId('right-panel')).toBeVisible()
    await expect(page.getByTestId('working-memory-card')).toContainText('src/app.ts')
    await page.getByTestId('input-global-memory').fill('所有工具单测必须用 bun test 执行')
    await page.getByTestId('btn-add-global-memory').click()
    await expect(page.getByTestId('global-memory-item')).toContainText('bun test')
    await page.screenshot({ path: join(SHOT_DIR, '08-memory-panel-1440-light.png') })

    // 7.5 验收门槛 3：工具执行中途点击停止按钮（abort），并立刻切回 Codex 接力继续
    await page.getByTestId('composer-input').fill('执行长命令中断测试')
    await page.getByTestId('btn-send').click()
    await expect(page.getByTestId('approval-card')).toBeVisible()
    await page.getByRole('button', { name: '允许本次' }).click()
    await expect(page.getByTestId('btn-abort')).toBeVisible({ timeout: 10_000 })
    await page.waitForTimeout(250)
    await page.getByTestId('btn-abort').click()
    await expect(page.getByTestId('btn-send')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('btn-model-trigger').click()
    await page.getByTestId('model-opt-gpt-5.4').click()
    await page.getByTestId('composer-input').fill('工具中断后切回 Codex 继续确认')
    await page.getByTestId('btn-send').click()
    await expect(page.getByText('工具中断后无缝接力')).toBeVisible({ timeout: 15_000 })

    // 8. 模拟强杀 utilityProcess 工作进程崩溃 -> 验证主窗口存活 + 自动重启恢复 JSONL + 续跑成功
    await page.evaluate(async () => {
      await window.yituoWork.debugCrashWorker?.()
    })
    await expect(page.getByTestId('worker-notice')).toBeVisible({ timeout: 10_000 })
    await page.waitForTimeout(400)
    await page.getByTestId('btn-model-trigger').click()
    await page.getByTestId('model-opt-deepseek-v4.1').click()
    await page.getByTestId('composer-input').fill('崩溃恢复后确认上下文是否完整')
    await page.getByTestId('btn-send').click()
    await expect(page.getByText('从恢复后的树状 JSONL 无损承接上下文')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('已压缩早期上下文')).toHaveCount(0)

    // 8.5 附件全链路验收（剪贴板贴图 + 本地文本/PDF + 成本联动 + 无视觉警告一键切换 + yituo-att:// 大图灯箱 + 轻量 JSONL + DeepSeek 降级续跑）
    const originalThreadId = await page.evaluate(async () => (await window.yituoWork.bootstrap()).activeThreadId)
    await page.getByTestId('btn-new-thread').click()
    await expect(page.getByTestId('active-thread-title')).toHaveText('新会话')

    // 切回视觉模型 gpt-5.4 并记录无附件基准预估费用
    await page.getByTestId('btn-model-trigger').click()
    await page.getByTestId('model-opt-gpt-5.4').click()
    await page.getByTestId('composer-input').fill('请结合截图、说明文档和 PDF 总结核心结论')
    await page.waitForTimeout(260)
    const baselineCostLabel = (await page.getByTestId('btn-cost-estimate').textContent()) ?? ''
    const baselineCostUsd = parseCostUsd(baselineCostLabel)
    expect(baselineCostUsd).toBeGreaterThan(0)

    // (a) 通过真实剪贴板粘贴事件（走 Composer.handlePaste -> ingestAttachmentBuffer）贴入 PNG 截图
    const samplePngBytes = Array.from(createSamplePng(96, 64))
    await page.evaluate((bytes) => {
      const textarea = document.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement | null
      if (!textarea) throw new Error('composer-input not found')
      const dt = new DataTransfer()
      const file = new File([new Uint8Array(bytes)], 'ui-preview.png', { type: 'image/png' })
      dt.items.add(file)
      const evt = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
      textarea.dispatchEvent(evt)
    }, samplePngBytes)

    // (b) 模拟文件选择框点击 btn-attach-file（走 pickAttachments -> AttachmentService.ingestPaths）挂入本地文本 + PDF
    const textPath = join(testHome, 'release-notes.md')
    const pdfPath = join(testHome, 'spec-brief.pdf')
    await electronApp.evaluate(({ dialog }, paths) => {
      const orig = dialog.showOpenDialog.bind(dialog)
      ;(globalThis as Record<string, unknown>).__origShowOpenDialog = orig
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [textPath, pdfPath])
    await page.getByTestId('btn-attach-file').click()
    await electronApp.evaluate(({ dialog }) => {
      const orig = (globalThis as Record<string, unknown>).__origShowOpenDialog as typeof dialog.showOpenDialog | undefined
      if (orig) dialog.showOpenDialog = orig
    })

    // 同步直接校验 preload IPC ingestAttachmentPaths / ingestAttachmentBuffer 契约与哈希去重
    const directIpcCheck = await page.evaluate(async ({ tPath, pngArr }) => {
      const boot = await window.yituoWork.bootstrap()
      const tid = boot.activeThreadId!
      const textRes = await window.yituoWork.ingestAttachmentPaths(tid, [tPath])
      const imgRes = await window.yituoWork.ingestAttachmentBuffer(tid, {
        name: 'ui-preview.png',
        mimeType: 'image/png',
        bytes: new Uint8Array(pngArr),
      })
      return {
        textKind: textRes[0]?.kind,
        textName: textRes[0]?.name,
        imgKind: imgRes.kind,
        imgPreviewUrl: imgRes.previewUrl ?? '',
      }
    }, { tPath: textPath, pngArr: samplePngBytes })
    expect(directIpcCheck.textKind).toBe('text')
    expect(directIpcCheck.textName).toBe('release-notes.md')
    expect(directIpcCheck.imgKind).toBe('image')
    expect(directIpcCheck.imgPreviewUrl).toMatch(/^yituo-att:\/\/asset\//)

    // 验证待发附件条正确渲染缩略图与文本/PDF 芯片
    const pendingBar = page.getByTestId('pending-attachments')
    await expect(pendingBar).toBeVisible({ timeout: 10_000 })
    await expect(pendingBar.locator('[data-testid^="pending-attachment-"]')).toHaveCount(3)
    await expect(pendingBar.locator('img')).toHaveCount(1)
    await expect(pendingBar).toContainText('release-notes.md')
    await expect(pendingBar).toContainText('spec-brief.pdf')
    await expect(pendingBar).toContainText('PDF')

    // 验证加入附件后（同模型 gpt-5.4）预估费用严格上升
    await page.waitForTimeout(300)
    const withAttCostLabel = (await page.getByTestId('btn-cost-estimate').textContent()) ?? ''
    const withAttCostUsd = parseCostUsd(withAttCostLabel)
    expect(withAttCostUsd).toBeGreaterThan(baselineCostUsd)

    // 切到无视觉模型 deepseek-v4.1：断言 vision-warning 出现并拍 14-attachments-composer-light.png
    await page.getByTestId('btn-model-trigger').click()
    await page.getByTestId('model-opt-deepseek-v4.1').click()
    await expect(page.getByTestId('vision-warning')).toBeVisible()
    await expect(page.getByTestId('vision-warning')).toContainText('当前模型不支持看图')
    await expect(page.getByTestId('btn-switch-vision-model')).toBeVisible()
    await page.waitForTimeout(220)
    await page.screenshot({ path: join(SHOT_DIR, '14-attachments-composer-light.png') })

    // 点击一键切换按钮切回视觉模型（gpt-5.4 或 claude-sonnet-4-6）
    await page.getByTestId('btn-switch-vision-model').click()
    await expect(page.getByTestId('vision-warning')).toHaveCount(0)
    await expect(page.getByTestId('btn-model-trigger')).toContainText(/gpt-5\.4|claude-sonnet-4-6/)

    // 发送带图 + 文本 + PDF 消息，验证气泡、yituo-att:// 读取、大图灯箱与轻量 JSONL
    await page.getByTestId('btn-send').click()
    await expect(page.getByText(/已收到 1 张图片与附件 \[.*release-notes\.md.*spec-brief\.pdf/)).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByTestId('message-attachments-images').locator('img')).toHaveCount(1)
    await expect(page.getByTestId('message-attachments-files')).toContainText('release-notes.md')
    await expect(page.getByTestId('message-attachments-files')).toContainText('spec-brief.pdf')
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(SHOT_DIR, '15-attachments-bubble-light.png') })

    const attFetchCheck = await page.evaluate(async () => {
      const img = document.querySelector('[data-testid="message-attachments-images"] img') as HTMLImageElement | null
      const src = img?.getAttribute('src') ?? ''
      const res = src ? await fetch(src) : null
      const blob = res && res.ok ? await res.blob() : null
      const boot = await window.yituoWork.bootstrap()
      const activeThread = boot.threads.find((t) => t.id === boot.activeThreadId)
      return {
        src,
        ok: Boolean(res?.ok),
        contentType: res?.headers.get('content-type') ?? '',
        bytes: blob?.size ?? 0,
        naturalWidth: img?.naturalWidth ?? 0,
        sessionPath: activeThread?.sessionPath ?? '',
      }
    })
    expect(attFetchCheck.src).toMatch(/^yituo-att:\/\/asset\//)
    expect(attFetchCheck.ok).toBe(true)
    expect(attFetchCheck.contentType).toContain('image/png')
    expect(attFetchCheck.bytes).toBeGreaterThan(80)
    expect(attFetchCheck.naturalWidth).toBe(96)
    expect(attFetchCheck.sessionPath).toBeTruthy()

    const attSessionJsonl = readFileSync(attFetchCheck.sessionPath, 'utf8')
    expect(attSessionJsonl).toContain('spec-brief.pdf')
    expect(attSessionJsonl).toContain('release-notes.md')
    expect(attSessionJsonl).not.toContain('data:image/')
    expect(attSessionJsonl).not.toContain('iVBORw0KGgo')
    expect(Buffer.byteLength(attSessionJsonl, 'utf8')).toBeLessThan(16_384)

    // 点击缩略图打开大图灯箱，按 Esc 关闭
    await page.locator('[data-testid^="message-image-"]').first().click()
    await expect(page.getByTestId('attachment-lightbox')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('attachment-lightbox')).toHaveCount(0)

    // 切到 deepseek-v4.1 续跑一轮：验证带图历史切到 DeepSeek 返回 HTTP 200 零报错
    await page.getByTestId('btn-model-trigger').click()
    await page.getByTestId('model-opt-deepseek-v4.1').click()
    const visionSwitch = mockServer.requests.length
    await page.getByTestId('composer-input').fill('请基于带图历史继续补充要点')
    await page.getByTestId('btn-send').click()
    await expect(page.getByText('已无损承接带图历史并自动降级图片，HTTP 200 零报错')).toBeVisible({
      timeout: 15_000,
    })

    const resumed = mockServer.requests.slice(visionSwitch)
    expect(resumed.map(req => req.model)).toEqual(['deepseek-v4.1'])
    const payload = JSON.stringify(resumed[0]!.body)
    expect(payload).toContain('[图片附件：')
    expect(payload).not.toMatch(/"image_url"|"type":"image"|data:image\//)
    console.log('视觉切到纯文本，收到带文件名的图片占位，无图片块或图片数据')

    // 切回原会话继续 52 轮长对话 + 大 Diff 压测与窄窗截图
    if (originalThreadId) {
      await page.getByTestId(`thread-item-${originalThreadId}`).click()
      await expect(page.getByTestId('active-thread-title')).toContainText('src/app.ts', { timeout: 10_000 })
    }

    await page.evaluate(id => window.yituoWork.setThreadArchived(id, false), historyId)
    await page.reload()
    await expect(page.getByTestId('active-thread-title')).toHaveText('结算复核')
    await page.getByTestId('btn-model-trigger').click()
    await page.getByTestId('model-opt-deepseek-v4.1').click()
    if ((await page.getByTestId('right-panel').count()) === 0) {
      await page.getByTestId('btn-toggle-right').click()
    }
    await page.getByTestId('tab-diff').click()
    await expect(page.getByTestId('diff-viewer')).toContainText('src/large-service.ts')
    const snapshot = await page.evaluate(async () => (await window.yituoWork.bootstrap()).activeSnapshot!)
    expect(snapshot.diffs[0]).toMatchObject({ additions: 150, deletions: 150 })

    // 测量 52 轮长对话滚屏帧耗时与零横向溢出
    await measureScroll(page, '52-round scroll')
    await page.waitForTimeout(160)

    // 验证滚到底部时，最后一条工具卡（展开按钮）不被桌宠遮挡
    const bottomPetOverlap = await page.evaluate(() => {
      const pet = document.querySelector('[data-testid="desk-pet"]')?.getBoundingClientRect()
      const cards = document.querySelectorAll('[data-testid^="tool-card-"]')
      const lastCard = cards[cards.length - 1]?.getBoundingClientRect()
      return Boolean(
        pet &&
          lastCard &&
          pet.left < lastCard.right &&
          pet.right > lastCard.left &&
          pet.top < lastCard.bottom &&
          pet.bottom > lastCard.top,
      )
    })
    expect(bottomPetOverlap).toBe(false)

    // 宽屏 1440×900 浅色长对话 + 大 Diff 截图
    await page.screenshot({ path: join(SHOT_DIR, '09-long50-diff-1440-light.png') })

    // 8.7 方案 A 上下文压缩全链路逐帧验收（触感进行态 -> 活态过程卡 -> 归档折叠条 + 摘要可展开检查点）
    const requestStart = mockServer.requests.length
    await page.getByTestId('btn-compact').click()
    await expect(page.getByTestId('btn-compact')).toHaveAttribute('data-compacting', 'true', { timeout: 3000 })
    await expect(page.getByTestId('compaction-progress-card')).toBeVisible({ timeout: 3000 })
    await page.waitForTimeout(160)
    await page.screenshot({ path: join(SHOT_DIR, '20-compacting-progress-light.png') })

    await expect(page.getByTestId('compaction-card')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('compaction-card')).toContainText('→')
    await expect(page.getByTestId('compaction-archived-toggle')).toBeVisible()
    await expect(page.getByTestId('compaction-archived-entries')).toHaveCount(0)

    // 展开压缩摘要核对 AI 结构化摘要，并展开归档原文后再收起
    await page.getByTestId('btn-toggle-compaction-summary').click()
    await expect(page.getByTestId('compaction-summary-panel')).toBeVisible()
    await expect(page.getByTestId('compaction-summary-panel')).toContainText('已拍板决策')
    expect(mockServer.requests.slice(requestStart).map(r => r.model)).toEqual(['deepseek-v4.1'])
    await expect(page.getByTestId('compaction-summary-panel')).toContainText('356 Token')
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(SHOT_DIR, '21-compaction-plan-a-light.png') })

    await page.getByTestId('compaction-archived-toggle').click()
    await expect(page.getByTestId('compaction-archived-entries')).toBeVisible()
    await page.getByTestId('compaction-archived-toggle').click()
    await expect(page.getByTestId('compaction-archived-entries')).toHaveCount(0)
    await page.getByTestId('btn-toggle-compaction-summary').click()

    // 8.8 内置 Pstack 命令面板（/ 调用 + 一行解释）+ 选项 A Skill 关键词自动高亮 + 插件设置页
    await page.getByTestId('composer-input').fill('/')
    await expect(page.getByTestId('slash-menu')).toBeVisible()
    await expect(page.getByTestId('slash-item-poteto')).toBeVisible()
    await expect(page.getByTestId('slash-item-sharpen')).toBeVisible()
    await expect(page.getByTestId('slash-desc-sharpen')).toContainText('深挖需求盲区')
    await expect(page.getByTestId('slash-item-review')).toBeVisible()
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(SHOT_DIR, '17-slash-menu-light.png') })

    // 键盘过滤并回车选中 /sharpen，确认高亮芯片出现且发送后落到用户气泡上
    await page.getByTestId('composer-input').fill('/shar')
    await expect(page.getByTestId('slash-item-sharpen')).toBeVisible()
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.getByTestId('active-skill-chip-sharpen')).toBeVisible()
    await page.getByTestId('composer-input').fill('帮我审查一下这段压缩状态机逻辑')
    await expect(page.getByTestId('active-skill-chip-review')).toBeVisible()
    await expect(page.getByTestId('skill-trigger-badge-review')).toContainText('触发')
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(SHOT_DIR, '18-skill-keyword-chip-light.png') })

    // 点 × 取消关键词自动触发的 review Skill，保留 /sharpen 发送并验证按需注入到达模型端
    await page.getByTestId('btn-remove-skill-review').click()
    await expect(page.getByTestId('active-skill-chip-review')).toHaveCount(0)
    await page.getByTestId('btn-send').click()
    await expect(page.getByTestId('message-invoked-skills').last()).toContainText('/sharpen')
    await expect(page.getByText('已按 /sharpen 需求深挖规范完成分析')).toBeVisible({ timeout: 15_000 })

    await page.getByTestId('btn-model-trigger').click()
    await expect(page.getByTestId('routing-mode-brain-collab')).toBeVisible()
    await page.getByTestId('routing-mode-brain-collab').click()
    await expect(page.getByTestId('routing-topology-summary')).toBeVisible()
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(SHOT_DIR, '22-brain-router-popover-light.png') })
    await page.keyboard.press('Escape')

    const planStart = mockServer.requests.length
    await page.getByTestId('composer-input').fill('为跨文件路由状态机的重构给出验证方案')
    await page.getByTestId('btn-send').click()
    await expect(page.getByTestId('route-decision-banner')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('先检查缓存失效后是否重新选模', { exact: false })).toBeVisible({ timeout: 15_000 })
    const collaboration = mockServer.requests.slice(planStart)
    expect(collaboration).toHaveLength(2)
    expect(collaboration[0]?.model).not.toBe(collaboration[1]?.model)
    expect(JSON.stringify(collaboration[1]?.body)).toContain('<architect_plan>')
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(SHOT_DIR, '23-brain-collab-route-light.png') })

    // 切回手动锁定 deepseek-v4.1 以保持后续窄窗断言模型名一致
    await page.getByTestId('btn-model-trigger').click()
    await page.getByTestId('model-opt-deepseek-v4.1').click()

    // 打开设置 -> 插件页签截图并验证开关生效
    await page.getByTestId('btn-open-settings').click()
    await page.getByTestId('settings-tab-plugins').click()
    await expect(page.getByTestId('plugins-settings-panel')).toBeVisible()
    await expect(page.getByTestId('plugin-row-sharpen')).toBeVisible()
    await expect(page.getByTestId('plugin-row-review')).toBeVisible()
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(SHOT_DIR, '19-settings-plugins-light.png') })
    await page.getByTestId('toggle-skill-unslop').click()
    await expect(page.getByTestId('toggle-skill-unslop')).toHaveAttribute('aria-checked', 'false')
    await page.getByTestId('toggle-skill-unslop').click()
    await expect(page.getByTestId('toggle-skill-unslop')).toHaveAttribute('aria-checked', 'true')

    // 切换深色主题 -> 宽屏 1440×900 深色截图
    await page.getByTestId('settings-tab-general').click()
    await page.getByTestId('theme-opt-dark').click()
    await page.getByRole('button', { name: '关闭' }).click()
    await page.waitForTimeout(220)
    await page.screenshot({ path: join(SHOT_DIR, '10-long50-diff-1440-dark.png') })

    // 窄窗 960×700 深色 & 浅色（验证零横向溢出、底部控件互不重叠、桌宠不溢出且不与底部控件/底条工具卡重叠）
    await electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      win?.setContentSize(960, 700)
    })
    await page.waitForTimeout(260)
    await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="timeline-scroll"]') as HTMLElement | null
      if (scroller) scroller.scrollTop = scroller.scrollHeight
    })
    await page.waitForTimeout(120)
    const checkNarrowLayout = () =>
      page.evaluate(() => {
        const intersects = (a?: DOMRect | null, b?: DOMRect | null): boolean =>
          Boolean(a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
        const sidebarRect = document.querySelector('[data-testid="sidebar"]')?.getBoundingClientRect() ?? null
        const collapseBtn = document.querySelector('[data-testid="btn-collapse-sidebar"]') as HTMLElement | null
        const addWsBtn = document.querySelector('[data-testid="btn-add-project"]') as HTMLElement | null
        const newThreadBtn = document.querySelector('[data-testid="btn-new-thread"]') as HTMLElement | null
        const collapseRect = collapseBtn?.getBoundingClientRect() ?? null
        const addWsRect = addWsBtn?.getBoundingClientRect() ?? null
        const newThreadRect = newThreadBtn?.getBoundingClientRect() ?? null

        const attachBtn = document.querySelector('[data-testid="btn-attach-file"]')?.getBoundingClientRect() ?? null
        const modelBtn = document.querySelector('[data-testid="btn-model-trigger"]') as HTMLElement | null
        const m = modelBtn?.getBoundingClientRect() ?? null
        const modelNameEl = modelBtn?.querySelector('span.font-mono') as HTMLElement | null
        const modelNameRect = modelNameEl?.getBoundingClientRect() ?? null
        const modelNameText = modelNameEl?.textContent?.trim() ?? ''
        const modelNameFullyVisible = Boolean(
          modelBtn &&
            m &&
            modelNameEl &&
            modelNameRect &&
            modelNameText === 'deepseek-v4.1' &&
            modelNameRect.width >= 80 &&
            modelNameEl.scrollWidth <= modelNameEl.clientWidth + 1 &&
            modelNameRect.right <= m.right + 1,
        )
        const t = document.querySelector('[data-testid="btn-thinking-trigger"]')?.getBoundingClientRect() ?? null
        const c = document.querySelector('[data-testid="btn-cost-estimate"]')?.getBoundingClientRect() ?? null
        const s = document.querySelector('[data-testid="btn-send"]')?.getBoundingClientRect() ?? null
        const pet = document.querySelector('[data-testid="desk-pet"]')?.getBoundingClientRect() ?? null
        const composerInput = document.querySelector('[data-testid="composer-input"]')?.getBoundingClientRect() ?? null
        const petOutOfBounds = Boolean(
          !pet ||
            pet.width <= 0 ||
            pet.height <= 0 ||
            pet.left < 0 ||
            pet.right > window.innerWidth + 1 ||
            pet.top < 0 ||
            pet.bottom > window.innerHeight + 1,
        )
        const bodyText = document.body.innerText
        return {
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          controlsOverlap:
            intersects(m, c) ||
            intersects(attachBtn, m) ||
            intersects(attachBtn, c) ||
            intersects(m, t) ||
            intersects(t, c) ||
            intersects(attachBtn, t),
          attachVisible: Boolean(attachBtn && attachBtn.width >= 20 && attachBtn.height >= 20),
          modelNameText,
          modelNameWidth: modelNameRect ? Number(modelNameRect.width.toFixed(1)) : 0,
          modelNameScrollWidth: modelNameEl?.scrollWidth ?? 0,
          modelNameClientWidth: modelNameEl?.clientWidth ?? 0,
          modelNameFullyVisible,
          sidebarTopbarValid: Boolean(
            sidebarRect &&
              collapseRect &&
              addWsRect &&
              newThreadRect &&
              collapseRect.left >= 78 &&
              collapseRect.top >= 0 &&
              collapseRect.bottom <= 45 &&
              collapseRect.right <= sidebarRect.right + 0.5 &&
              addWsRect.height <= 34 &&
              newThreadRect.height <= 34 &&
              !intersects(collapseRect, newThreadRect) &&
              !intersects(collapseRect, addWsRect) &&
              !intersects(addWsRect, newThreadRect) &&
              addWsRect.right <= sidebarRect.right + 0.5 &&
              newThreadRect.right <= sidebarRect.right + 0.5 &&
              addWsBtn!.scrollWidth <= addWsBtn!.clientWidth + 1 &&
              newThreadBtn!.scrollWidth <= newThreadBtn!.clientWidth + 1,
          ),
          hasForbiddenTerm: bodyText.includes('线程') || bodyText.includes('Root User'),
          petOutOfBounds,
          petOverlapsModel: intersects(pet, m),
          petOverlapsCost: intersects(pet, c),
          petOverlapsSend: intersects(pet, s),
          petOverlapsComposer: intersects(pet, composerInput),
          petOverlapsAttach: intersects(pet, attachBtn),
        }
      })

    const narrowDarkCheck = await checkNarrowLayout()
    expect(narrowDarkCheck.overflowX).toBe(false)
    expect(narrowDarkCheck.controlsOverlap).toBe(false)
    expect(narrowDarkCheck.attachVisible).toBe(true)
    expect(narrowDarkCheck.modelNameText).toBe('deepseek-v4.1')
    expect(narrowDarkCheck.modelNameFullyVisible).toBe(true)
    expect(narrowDarkCheck.sidebarTopbarValid).toBe(true)
    expect(narrowDarkCheck.hasForbiddenTerm).toBe(false)
    expect(narrowDarkCheck.petOutOfBounds).toBe(false)
    expect(narrowDarkCheck.petOverlapsModel).toBe(false)
    expect(narrowDarkCheck.petOverlapsCost).toBe(false)
    expect(narrowDarkCheck.petOverlapsSend).toBe(false)
    expect(narrowDarkCheck.petOverlapsComposer).toBe(false)
    expect(narrowDarkCheck.petOverlapsAttach).toBe(false)
    await page.screenshot({ path: join(SHOT_DIR, '11-narrow-960-dark.png') })

    await page.getByTestId('btn-open-settings').click()
    await page.getByTestId('theme-opt-light').click()
    await page.getByRole('button', { name: '关闭' }).click()
    await page.waitForTimeout(220)
    const narrowLightCheck = await checkNarrowLayout()
    expect(narrowLightCheck.overflowX).toBe(false)
    expect(narrowLightCheck.controlsOverlap).toBe(false)
    expect(narrowLightCheck.attachVisible).toBe(true)
    expect(narrowLightCheck.modelNameText).toBe('deepseek-v4.1')
    expect(narrowLightCheck.modelNameFullyVisible).toBe(true)
    expect(narrowLightCheck.sidebarTopbarValid).toBe(true)
    expect(narrowLightCheck.hasForbiddenTerm).toBe(false)
    expect(narrowLightCheck.petOutOfBounds).toBe(false)
    expect(narrowLightCheck.petOverlapsModel).toBe(false)
    expect(narrowLightCheck.petOverlapsCost).toBe(false)
    expect(narrowLightCheck.petOverlapsSend).toBe(false)
    expect(narrowLightCheck.petOverlapsComposer).toBe(false)
    expect(narrowLightCheck.petOverlapsAttach).toBe(false)
    await page.screenshot({ path: join(SHOT_DIR, '12-narrow-960-light.png') })

    // 10. 退出登录验证清理凭据回到登录态并校验开源 BYOK 表单入口
    await page.getByTestId('btn-open-settings').click()
    await page.getByTestId('btn-logout').click()
    await expect(page.getByTestId('btn-login-yituo')).toBeVisible()
    await page.getByTestId('btn-toggle-byok').click()
    await expect(page.getByTestId('byok-form')).toBeVisible()
    await page.waitForTimeout(140)
    await page.screenshot({ path: join(SHOT_DIR, '24-auth-byok-light.png') })

    // 断言全程零控制台未捕获报错
    expect(pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  })
})
