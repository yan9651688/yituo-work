import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const ROOT = resolve(__dirname, '..')
const RELEASE_DIR = join(ROOT, 'release')
const DOWNLOAD_PREFIX = '/downloads/yituo-ai/work/'
const DEFAULT_RELEASE_NOTES =
  '自研极简 Harness Agent 桌面工作台首发：4 原子工具与独立进程内核，支持同一任务内跨 Codex、Claude、DeepSeek 原生无缝接力，内置单次成本预估、双层记忆、三入口附件上传与 110 只状态联动桌宠。'

interface ReleaseManifest {
  version: string
  published_at: string
  notes: string
  mac: {
    url: string
    sha512: string
    size: number
    dmg: string
    dmg_size: number
  }
  win: {
    url: string
    sha512: string
    size: number
  }
}

function formatLocalDate(date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

async function computeFileDigest(filePath: string): Promise<{ size: number; sha512: string }> {
  if (!existsSync(filePath)) {
    throw new Error(`缺少发布产物文件：${filePath}`)
  }
  const st = statSync(filePath)
  if (!st.isFile() || st.size <= 0) {
    throw new Error(`发布产物文件无效或为空：${filePath}`)
  }

  const hash = createHash('sha512')
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', rejectPromise)
    stream.on('end', resolvePromise)
  })

  return {
    size: st.size,
    sha512: hash.digest('hex').toLowerCase(),
  }
}

async function main(): Promise<void> {
  const pkgPath = join(ROOT, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
  const version = String(pkg.version ?? '').trim()
  if (!version) {
    throw new Error('package.json 中缺少有效 version 字段')
  }

  const macZipName = `YituoWork-${version}-mac-arm64.zip`
  const macDmgName = `YituoWork-${version}-mac-arm64.dmg`
  const winExeName = `YituoWork-${version}-win-x64.exe`

  const [macZip, macDmg, winExe] = await Promise.all([
    computeFileDigest(join(RELEASE_DIR, macZipName)),
    computeFileDigest(join(RELEASE_DIR, macDmgName)),
    computeFileDigest(join(RELEASE_DIR, winExeName)),
  ])

  const manifest: ReleaseManifest = {
    version,
    published_at: process.env.YITUO_RELEASE_DATE?.trim() || formatLocalDate(),
    notes: process.env.YITUO_RELEASE_NOTES?.trim() || DEFAULT_RELEASE_NOTES,
    mac: {
      url: `${DOWNLOAD_PREFIX}${macZipName}`,
      sha512: macZip.sha512,
      size: macZip.size,
      dmg: `${DOWNLOAD_PREFIX}${macDmgName}`,
      dmg_size: macDmg.size,
    },
    win: {
      url: `${DOWNLOAD_PREFIX}${winExeName}`,
      sha512: winExe.sha512,
      size: winExe.size,
    },
  }

  const outputPath = join(RELEASE_DIR, 'latest.json')
  writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`Generated ${outputPath}`)
  console.log(JSON.stringify(manifest, null, 2))
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
