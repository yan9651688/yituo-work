import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const ROOT = resolve(__dirname, '..')
const RELEASE_DIR = resolve(ROOT, process.env.YITUO_RELEASE_DIR || 'release')
const DOWNLOAD_PREFIX = '/downloads/yituo-ai/work/'
const DEFAULT_RELEASE_NOTES =
  '换模型接着做。主模型按需委派，同名模型可指定连接。不用工具时精简请求，长对话可查原文。全局与项目记忆分开管理。'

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
    dmg_sha512: string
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

async function computeFileDigest(filePath: string) {
  if (!existsSync(filePath)) {
    throw new Error(`缺少发布产物文件：${filePath}`)
  }
  const st = statSync(filePath)
  if (!st.isFile() || st.size <= 0) {
    throw new Error(`发布产物文件无效或为空：${filePath}`)
  }

  const hash = createHash('sha512')
  const sha256 = createHash('sha256')
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => {
      hash.update(chunk)
      sha256.update(chunk)
    })
    stream.on('error', rejectPromise)
    stream.on('end', resolvePromise)
  })

  return {
    size: st.size,
    sha256: sha256.digest('hex'),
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
      dmg_sha512: macDmg.sha512,
    },
    win: {
      url: `${DOWNLOAD_PREFIX}${winExeName}`,
      sha512: winExe.sha512,
      size: winExe.size,
    },
  }

  const outputPath = join(RELEASE_DIR, 'latest.json')
  const checksums = [
    `${macDmg.sha256}  ${macDmgName}`,
    `${macZip.sha256}  ${macZipName}`,
    `${winExe.sha256}  ${winExeName}`,
  ].join('\n')
  writeFileSync(join(RELEASE_DIR, 'SHA256SUMS.txt'), checksums + '\n', 'utf8')
  writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`Generated ${outputPath}`)
  console.log(JSON.stringify(manifest, null, 2))
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
