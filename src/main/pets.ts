/**
 * 易拓·Work 桌宠目录与自定义导入服务
 *
 * 职责与安全边界：
 * - 自动定位内置 110 只桌宠目录（兼容打包后 process.resourcesPath 与开发环境 out/main）
 * - 扫描并优先加载用户自定义桌宠目录（userData/custom-pets）
 * - 严格校验 petId、spritesheet basename、扩展名、文件大小与图片魔数，杜绝路径穿越与符号链接逃逸
 * - 安全导入单只桌宠目录或 .zip 压缩包（先验目录结构与解压上限，再解压到临时目录校验落盘）
 */

import { app, dialog, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { PetItem } from '../shared/types'

const execFileAsync = promisify(execFile)

export const PET_PROTOCOL_SCHEME = 'yituo-pet'
export const PET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SPRITE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(webp|png)$/i

const MAX_MANIFEST_BYTES = 128 * 1024
const MAX_SPRITE_BYTES = 8 * 1024 * 1024
const MAX_ZIP_ARCHIVE_BYTES = 24 * 1024 * 1024
const MAX_ZIP_UNCOMPRESSED_BYTES = 24 * 1024 * 1024
const MAX_ZIP_ENTRIES = 100

interface RawPetManifest {
  id?: unknown
  displayName?: unknown
  description?: unknown
  spritesheetPath?: unknown
  spriteVersion?: unknown
  spriteVersionNumber?: unknown
}

interface RawPetsIndex {
  pets?: RawPetManifest[]
}

export interface PetCatalogOptions {
  builtinDir?: string
}

export function getSpriteContentType(filePath: string): string {
  return extname(filePath).toLowerCase() === '.png' ? 'image/png' : 'image/webp'
}

function sanitizeSpriteFilename(raw?: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') {
    return 'spritesheet.webp'
  }
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().replace(/\\/g, '/')
  if (!normalized) return 'spritesheet.webp'
  const file = basename(normalized)
  if (!file || file.includes('..') || !SPRITE_FILENAME_RE.test(file)) {
    return null
  }
  return file
}

function parseSpriteVersion(raw: RawPetManifest): 1 | 2 {
  return raw.spriteVersion === 2 || raw.spriteVersionNumber === 2 ? 2 : 1
}

function buildSpriteUrl(petId: string, spriteFilename: string): string {
  return `${PET_PROTOCOL_SCHEME}://asset/${encodeURIComponent(petId)}/${encodeURIComponent(spriteFilename)}`
}

function isWithinDir(parentDir: string, targetPath: string): boolean {
  try {
    const parentReal = realpathSync(parentDir)
    const targetReal = realpathSync(targetPath)
    const isWin = process.platform === 'win32'
    const normalizedParent = isWin ? parentReal.toLowerCase() : parentReal
    const normalizedTarget = isWin ? targetReal.toLowerCase() : targetReal
    const prefix = normalizedParent.endsWith(sep) ? normalizedParent : normalizedParent + sep
    return normalizedTarget === normalizedParent || normalizedTarget.startsWith(prefix)
  } catch {
    return false
  }
}

function validateSpriteMagic(buf: Buffer, filename: string): boolean {
  const ext = extname(filename).toLowerCase()
  if (ext === '.webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    )
  }
  if (ext === '.png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    )
  }
  return false
}

function readJsonManifest(manifestPath: string): RawPetManifest | null {
  try {
    const st = lstatSync(manifestPath)
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_MANIFEST_BYTES) {
      return null
    }
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    return parsed as RawPetManifest
  } catch {
    return null
  }
}

function resolveBuiltinPetsDir(): string {
  const candidates: string[] = []
  let isPackaged = false
  let appPath = ''
  try {
    isPackaged = Boolean(app?.isPackaged)
    appPath = app?.getAppPath?.() ?? ''
  } catch {
    // 非 Electron 宿主环境下回退到相对路径
  }

  const resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''

  if (isPackaged) {
    if (resourcesPath) {
      candidates.push(join(resourcesPath, 'pets'))
      candidates.push(join(resourcesPath, 'resources', 'pets'))
    }
    if (appPath) {
      candidates.push(join(appPath, 'resources', 'pets'))
    }
    candidates.push(join(__dirname, '../../resources/pets'))
  } else {
    if (appPath) {
      candidates.push(join(appPath, 'resources', 'pets'))
    }
    candidates.push(join(__dirname, '../../resources/pets'))
    candidates.push(join(process.cwd(), 'resources', 'pets'))
    if (resourcesPath) {
      candidates.push(join(resourcesPath, 'pets'))
    }
  }

  for (const dir of candidates) {
    if (existsSync(join(dir, 'pets-index.json'))) {
      return dir
    }
  }
  return candidates[0] ?? join(__dirname, '../../resources/pets')
}

function findPetDirectories(rootDir: string, maxDepth = 3): string[] {
  const found: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]

  while (queue.length > 0) {
    const current = queue.shift()!
    if (!isWithinDir(rootDir, current.dir)) continue

    const manifestCandidate = join(current.dir, 'pet.json')
    if (existsSync(manifestCandidate)) {
      const st = lstatSync(manifestCandidate)
      if (st.isFile() && !st.isSymbolicLink()) {
        found.push(current.dir)
        continue
      }
    }

    if (current.depth >= maxDepth) continue
    let entries: string[]
    try {
      entries = readdirSync(current.dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (name === '__MACOSX' || name.startsWith('.')) continue
      const next = join(current.dir, name)
      try {
        const st = lstatSync(next)
        if (st.isDirectory() && !st.isSymbolicLink()) {
          queue.push({ dir: next, depth: current.depth + 1 })
        }
      } catch {
        continue
      }
    }
  }
  return found
}

export interface ZipEntryMeta {
  fullName: string
  length?: number
  isSymlink?: boolean
}

export interface ZipExtractDeps {
  platform?: NodeJS.Platform
  execFile?: (
    file: string,
    args: readonly string[],
    options: {
      maxBuffer?: number
      timeout?: number
      env?: NodeJS.ProcessEnv
      windowsHide?: boolean
    },
  ) => Promise<{ stdout: string; stderr: string }>
}

export const WINDOWS_ZIP_INSPECT_PS = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$zip = [System.IO.Compression.ZipFile]::OpenRead($env:YITUO_ZIP_PATH)',
  'try {',
  '  $list = New-Object System.Collections.ArrayList',
  '  foreach ($e in $zip.Entries) {',
  '    $extAttr = 0',
  '    try { $extAttr = [int64]$e.ExternalAttributes } catch { $extAttr = 0 }',
  '    $isSym = ((($extAttr -shr 16) -band 0xF000) -eq 0xA000)',
  '    [void]$list.Add([PSCustomObject]@{ fullName = [string]$e.FullName; length = [int64]$e.Length; isSymlink = $isSym })',
  '  }',
  '  ConvertTo-Json -InputObject @($list) -Compress -Depth 3',
  '} finally {',
  '  $zip.Dispose()',
  '}',
].join('; ')

export const WINDOWS_ZIP_EXTRACT_PS = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$root = [System.IO.Path]::GetFullPath($env:YITUO_EXTRACT_DIR)',
  'if (-not $root.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $root += [System.IO.Path]::DirectorySeparatorChar }',
  '$zip = [System.IO.Compression.ZipFile]::OpenRead($env:YITUO_ZIP_PATH)',
  'try {',
  '  foreach ($e in $zip.Entries) {',
  '    $rawName = [string]$e.FullName',
  '    if ([string]::IsNullOrWhiteSpace($rawName)) { continue }',
  "    $rel = $rawName -replace '/', '\\'",
  '    $dest = [System.IO.Path]::GetFullPath((Join-Path $root $rel))',
  '    if (-not $dest.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Unsafe zip entry path" }',
  "    if ($rawName.EndsWith('/') -or $rawName.EndsWith('\\')) {",
  '      [System.IO.Directory]::CreateDirectory($dest) | Out-Null',
  '    } else {',
  '      $parent = [System.IO.Path]::GetDirectoryName($dest)',
  '      if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }',
  '      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dest, $true)',
  '    }',
  '  }',
  '} finally {',
  '  $zip.Dispose()',
  '}',
].join('; ')

export function parseWindowsZipInspectOutput(stdout: string): ZipEntryMeta[] {
  const cleaned = stdout.replace(/^\uFEFF/, '').trim()
  if (!cleaned) return []
  const parsed = JSON.parse(cleaned) as unknown
  const rawList = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
  const entries: ZipEntryMeta[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const fullName = typeof rec.fullName === 'string' ? rec.fullName.trim() : ''
    if (!fullName) continue
    const length =
      typeof rec.length === 'number' && Number.isFinite(rec.length) ? rec.length : undefined
    const isSymlink = rec.isSymlink === true
    entries.push({ fullName, length, isSymlink })
  }
  return entries
}

export function validateZipEntries(entries: ZipEntryMeta[], declaredTotalBytes?: number): void {
  if (entries.length === 0) {
    throw new Error('压缩包内容无效或文件数量超限')
  }
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error('压缩包内文件过多，请导入单只桌宠压缩包')
  }
  if (
    declaredTotalBytes !== undefined &&
    (!Number.isFinite(declaredTotalBytes) ||
      declaredTotalBytes < 0 ||
      declaredTotalBytes > MAX_ZIP_UNCOMPRESSED_BYTES)
  ) {
    throw new Error('压缩包解压后体积超过 24MB 上限')
  }

  let totalBytes = 0
  for (const entry of entries) {
    const name = entry.fullName
    if (
      !name ||
      name.includes('\0') ||
      name.startsWith('/') ||
      name.startsWith('\\') ||
      /^[A-Za-z]:/.test(name)
    ) {
      throw new Error('压缩包包含不安全的绝对路径，已阻止导入')
    }
    const parts = name.replace(/\\/g, '/').split('/')
    if (parts.some((segment) => segment === '..')) {
      throw new Error('压缩包包含非法路径穿越，已阻止导入')
    }
    if (entry.isSymlink) {
      throw new Error('压缩包包含符号链接，已阻止导入')
    }
    if (entry.length !== undefined) {
      if (!Number.isFinite(entry.length) || entry.length < 0) {
        throw new Error('压缩包内容无效或文件数量超限')
      }
      totalBytes += entry.length
      if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error('压缩包解压后体积超过 24MB 上限')
      }
    }
  }
}

export async function inspectAndExtractZip(
  zipPath: string,
  extractDir: string,
  deps: ZipExtractDeps = {},
): Promise<void> {
  const archiveStat = lstatSync(zipPath)
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink()) {
    throw new Error('请选择有效的桌宠压缩包文件')
  }
  if (archiveStat.size <= 0 || archiveStat.size > MAX_ZIP_ARCHIVE_BYTES) {
    throw new Error('桌宠压缩包大小超过 24MB 上限')
  }

  const platform = deps.platform ?? process.platform
  const runExecFile = deps.execFile ?? execFileAsync

  if (platform === 'win32') {
    let entries: ZipEntryMeta[]
    try {
      const { stdout } = await runExecFile(
        'powershell.exe',
        ['-NoProfile', '-Command', WINDOWS_ZIP_INSPECT_PS],
        {
          maxBuffer: 2 * 1024 * 1024,
          timeout: 15_000,
          windowsHide: true,
          env: { ...process.env, YITUO_ZIP_PATH: zipPath },
        },
      )
      entries = parseWindowsZipInspectOutput(stdout)
    } catch {
      throw new Error('无法解析压缩包，请确认文件为有效的 .zip 格式')
    }

    validateZipEntries(entries)

    try {
      await runExecFile('powershell.exe', ['-NoProfile', '-Command', WINDOWS_ZIP_EXTRACT_PS], {
        maxBuffer: 2 * 1024 * 1024,
        timeout: 20_000,
        windowsHide: true,
        env: { ...process.env, YITUO_ZIP_PATH: zipPath, YITUO_EXTRACT_DIR: extractDir },
      })
    } catch {
      throw new Error('解压桌宠压缩包失败')
    }
    return
  }

  let totalInfo = ''
  let listInfo = ''
  let modeInfo = ''
  try {
    const cEnv = { ...process.env, LC_ALL: 'C' }
    const [totals, names, modes] = await Promise.all([
      runExecFile('unzip', ['-Zt', zipPath], { maxBuffer: 1024 * 1024, env: cEnv }),
      runExecFile('unzip', ['-Z1', zipPath], { maxBuffer: 1024 * 1024, env: cEnv }),
      runExecFile('unzip', ['-Zl', zipPath], { maxBuffer: 1024 * 1024, env: cEnv }),
    ])
    totalInfo = totals.stdout
    listInfo = names.stdout
    modeInfo = modes.stdout
  } catch {
    throw new Error('无法解析压缩包，请确认文件为有效的 .zip 格式')
  }

  let declaredTotalBytes: number | undefined
  const totalMatch = /(\d+)\s+files?,\s+(\d+)\s+bytes\s+uncompressed/i.exec(totalInfo)
  if (totalMatch) {
    const fileCount = Number(totalMatch[1])
    declaredTotalBytes = Number(totalMatch[2])
    if (fileCount > MAX_ZIP_ENTRIES) {
      throw new Error('压缩包内文件过多，请导入单只桌宠压缩包')
    }
  }

  const symlinkPresent = modeInfo
    .split(/\r?\n/)
    .some((line) => /^l[rwx-]{9}\s/.test(line.trimStart()))

  const entries: ZipEntryMeta[] = listInfo
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((fullName) => ({ fullName }))

  validateZipEntries(entries, declaredTotalBytes)

  if (symlinkPresent) {
    throw new Error('压缩包包含符号链接，已阻止导入')
  }

  try {
    await runExecFile('unzip', ['-qq', '-o', zipPath, '-d', extractDir], {
      maxBuffer: 2 * 1024 * 1024,
    })
  } catch {
    throw new Error('解压桌宠压缩包失败')
  }
}

export class PetCatalogService {
  readonly builtinDir: string
  readonly customDir: string

  constructor(userDataDir: string, options: PetCatalogOptions = {}) {
    this.builtinDir = options.builtinDir ? resolve(options.builtinDir) : resolveBuiltinPetsDir()
    this.customDir = join(resolve(userDataDir), 'custom-pets')
  }

  listPets(): PetItem[] {
    const items: PetItem[] = []
    const seen = new Set<string>()

    // 1. 优先扫描自定义导入桌宠（若与内置同 id，自定义覆盖内置）
    for (const pet of this.scanCustomPets()) {
      if (seen.has(pet.id)) continue
      seen.add(pet.id)
      items.push(pet)
    }

    // 2. 加载内置 110 只桌宠（按 pets-index.json 顺序保持一致）
    for (const pet of this.readBuiltinPets()) {
      if (seen.has(pet.id)) continue
      seen.add(pet.id)
      items.push(pet)
    }

    return items
  }

  resolveSpritePath(petId: string, requestedFilename?: string): string | null {
    if (!PET_ID_RE.test(petId)) return null

    if (requestedFilename !== undefined) {
      if (
        !requestedFilename ||
        requestedFilename.includes('..') ||
        basename(requestedFilename) !== requestedFilename ||
        !SPRITE_FILENAME_RE.test(requestedFilename)
      ) {
        return null
      }
    }

    // 先查 custom-pets，再查内置 resources/pets
    const customHit = this.resolveSpriteInBase(this.customDir, petId, requestedFilename)
    if (customHit) return customHit

    return this.resolveSpriteInBase(this.builtinDir, petId, requestedFilename)
  }

  isCustomSpritePath(filePath: string): boolean {
    return existsSync(this.customDir) && isWithinDir(this.customDir, filePath)
  }

  async importFromDirectoryOrZip(
    mainWindow?: BrowserWindow,
  ): Promise<{ pets: PetItem[]; importedId?: string }> {
    const dialogOptions: Electron.OpenDialogOptions = {
      title: '导入桌宠（文件夹或 .zip 压缩包）',
      properties: ['openFile', 'openDirectory'],
      filters: [{ name: '桌宠压缩包', extensions: ['zip'] }],
    }

    const picked = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)

    if (picked.canceled || !picked.filePaths[0]) {
      return { pets: this.listPets() }
    }

    return this.importFromPath(picked.filePaths[0])
  }

  async importFromPath(sourcePath: string): Promise<{ pets: PetItem[]; importedId: string }> {
    const resolvedSource = resolve(sourcePath)
    if (!existsSync(resolvedSource)) {
      throw new Error('所选路径不存在')
    }

    const srcStat = lstatSync(resolvedSource)
    let tmpDir: string | null = null

    try {
      let inspectRoot = resolvedSource
      if (srcStat.isFile()) {
        if (extname(resolvedSource).toLowerCase() !== '.zip') {
          throw new Error('仅支持导入包含 pet.json 的文件夹或 .zip 压缩包')
        }
        tmpDir = mkdtempSync(join(tmpdir(), 'yituo-pet-import-'))
        await inspectAndExtractZip(resolvedSource, tmpDir)
        inspectRoot = tmpDir
      } else if (!srcStat.isDirectory() || srcStat.isSymbolicLink()) {
        throw new Error('不支持的文件类型')
      }

      const petDirs = findPetDirectories(inspectRoot, 3)
      if (petDirs.length === 0) {
        throw new Error('未在所选内容中找到有效的 pet.json')
      }
      if (petDirs.length > 1) {
        throw new Error('检测到多只桌宠，请导入单只桌宠目录或压缩包')
      }

      const petDir = petDirs[0]!
      const manifestPath = join(petDir, 'pet.json')
      const manifest = readJsonManifest(manifestPath)
      if (!manifest) {
        throw new Error('pet.json 无法解析或格式无效')
      }

      const rawId = typeof manifest.id === 'string' ? manifest.id.trim().toLowerCase() : ''
      if (!PET_ID_RE.test(rawId)) {
        throw new Error('pet.json 缺少有效的 id（仅支持小写字母、数字、- 和 _，长度 1–64）')
      }

      const spriteFile = sanitizeSpriteFilename(manifest.spritesheetPath)
      if (!spriteFile) {
        throw new Error('pet.json 中的 spritesheetPath 仅支持 .webp 或 .png 文件名')
      }

      const spriteSrc = join(petDir, spriteFile)
      if (!existsSync(spriteSrc) || !isWithinDir(petDir, spriteSrc)) {
        throw new Error(`未找到精灵图文件 ${spriteFile}`)
      }

      const spriteStat = lstatSync(spriteSrc)
      if (!spriteStat.isFile() || spriteStat.isSymbolicLink()) {
        throw new Error('精灵图必须是常规图片文件')
      }
      if (spriteStat.size <= 0 || spriteStat.size > MAX_SPRITE_BYTES) {
        throw new Error('桌宠精灵图不能超过 8MB')
      }

      const spriteBuf = readFileSync(spriteSrc)
      if (!validateSpriteMagic(spriteBuf, spriteFile)) {
        throw new Error('精灵图文件内容损坏，仅支持有效的 WebP 或 PNG 图片')
      }

      const spriteVersion = parseSpriteVersion(manifest)
      const displayName =
        typeof manifest.displayName === 'string' && manifest.displayName.trim()
          ? manifest.displayName.trim().slice(0, 64)
          : rawId
      const description =
        typeof manifest.description === 'string' ? manifest.description.trim().slice(0, 240) : ''

      mkdirSync(this.customDir, { recursive: true })
      const targetDir = join(this.customDir, rawId)
      if (resolve(targetDir) !== join(resolve(this.customDir), rawId)) {
        throw new Error('目标目录校验失败')
      }

      const stagingDir = join(this.customDir, `.staging-${rawId}-${randomUUID().slice(0, 8)}`)
      const backupDir = join(this.customDir, `.backup-${rawId}-${randomUUID().slice(0, 8)}`)
      let movedOldToBackup = false

      try {
        mkdirSync(stagingDir, { recursive: true })
        const normalizedManifest = {
          id: rawId,
          displayName,
          description,
          spritesheetPath: spriteFile,
          spriteVersionNumber: spriteVersion,
        }
        writeFileSync(
          join(stagingDir, 'pet.json'),
          `${JSON.stringify(normalizedManifest, null, 2)}\n`,
          'utf8',
        )
        writeFileSync(join(stagingDir, spriteFile), spriteBuf)

        if (existsSync(targetDir)) {
          renameSync(targetDir, backupDir)
          movedOldToBackup = true
        }
        renameSync(stagingDir, targetDir)
        if (movedOldToBackup && existsSync(backupDir)) {
          rmSync(backupDir, { recursive: true, force: true })
        }
      } catch (err) {
        if (existsSync(stagingDir)) {
          rmSync(stagingDir, { recursive: true, force: true })
        }
        if (movedOldToBackup && existsSync(backupDir) && !existsSync(targetDir)) {
          try {
            renameSync(backupDir, targetDir)
          } catch {
            // ignore rollback error
          }
        }
        throw err
      }

      return {
        pets: this.listPets(),
        importedId: rawId,
      }
    } finally {
      if (tmpDir && existsSync(tmpDir)) {
        rmSync(tmpDir, { recursive: true, force: true })
      }
    }
  }

  private resolveSpriteInBase(
    baseDir: string,
    petId: string,
    requestedFilename?: string,
  ): string | null {
    if (!existsSync(baseDir)) return null
    const petDir = join(baseDir, petId)
    if (!existsSync(petDir)) return null

    try {
      const dirStat = lstatSync(petDir)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null
    } catch {
      return null
    }
    if (!isWithinDir(baseDir, petDir)) return null

    const manifest = readJsonManifest(join(petDir, 'pet.json'))
    const declaredFile = sanitizeSpriteFilename(manifest?.spritesheetPath)
    if (!declaredFile) return null

    if (requestedFilename !== undefined && requestedFilename !== declaredFile) {
      return null
    }

    const spritePath = join(petDir, declaredFile)
    if (!existsSync(spritePath)) return null

    try {
      const fileStat = lstatSync(spritePath)
      if (
        !fileStat.isFile() ||
        fileStat.isSymbolicLink() ||
        fileStat.size <= 0 ||
        fileStat.size > MAX_SPRITE_BYTES
      ) {
        return null
      }
      if (!isWithinDir(petDir, spritePath)) return null
      return realpathSync(spritePath)
    } catch {
      return null
    }
  }

  private scanCustomPets(): PetItem[] {
    if (!existsSync(this.customDir)) return []
    let entries: string[]
    try {
      entries = readdirSync(this.customDir).sort()
    } catch {
      return []
    }

    const result: PetItem[] = []
    for (const dirName of entries) {
      if (!PET_ID_RE.test(dirName)) continue
      const petDir = join(this.customDir, dirName)
      try {
        const st = lstatSync(petDir)
        if (!st.isDirectory() || st.isSymbolicLink()) continue
      } catch {
        continue
      }
      if (!isWithinDir(this.customDir, petDir)) continue

      const manifest = readJsonManifest(join(petDir, 'pet.json'))
      if (!manifest) continue

      const spriteFile = sanitizeSpriteFilename(manifest.spritesheetPath)
      if (!spriteFile) continue

      const spritePath = join(petDir, spriteFile)
      if (!existsSync(spritePath)) continue
      try {
        const st = lstatSync(spritePath)
        if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_SPRITE_BYTES) {
          continue
        }
      } catch {
        continue
      }
      if (!isWithinDir(petDir, spritePath)) continue

      const displayName =
        typeof manifest.displayName === 'string' && manifest.displayName.trim()
          ? manifest.displayName.trim()
          : dirName
      const description =
        typeof manifest.description === 'string' ? manifest.description.trim() : ''

      result.push({
        id: dirName,
        displayName,
        description,
        spriteVersion: parseSpriteVersion(manifest),
        spriteUrl: buildSpriteUrl(dirName, spriteFile),
        source: 'custom',
      })
    }
    return result
  }

  private readBuiltinPets(): PetItem[] {
    if (!existsSync(this.builtinDir)) return []

    const indexPath = join(this.builtinDir, 'pets-index.json')
    if (existsSync(indexPath)) {
      try {
        const raw = JSON.parse(readFileSync(indexPath, 'utf8')) as RawPetsIndex | RawPetManifest[]
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.pets) ? raw.pets : []
        const items: PetItem[] = []

        for (const entry of list) {
          if (!entry || typeof entry !== 'object') continue
          const id = typeof entry.id === 'string' ? entry.id.trim() : ''
          if (!PET_ID_RE.test(id)) continue

          const spriteFile = sanitizeSpriteFilename(entry.spritesheetPath)
          if (!spriteFile) continue

          const spritePath = join(this.builtinDir, id, spriteFile)
          if (!existsSync(spritePath)) continue

          const displayName =
            typeof entry.displayName === 'string' && entry.displayName.trim()
              ? entry.displayName.trim()
              : id
          const description =
            typeof entry.description === 'string' ? entry.description.trim() : ''

          items.push({
            id,
            displayName,
            description,
            spriteVersion: parseSpriteVersion(entry),
            spriteUrl: buildSpriteUrl(id, spriteFile),
            source: 'builtin',
          })
        }

        if (items.length > 0) return items
      } catch {
        // 索引损坏时回退扫描内置目录
      }
    }

    // 兜底：扫描内置目录子文件夹
    let entries: string[]
    try {
      entries = readdirSync(this.builtinDir).sort()
    } catch {
      return []
    }
    const fallback: PetItem[] = []
    for (const dirName of entries) {
      if (!PET_ID_RE.test(dirName)) continue
      const petDir = join(this.builtinDir, dirName)
      const manifest = readJsonManifest(join(petDir, 'pet.json'))
      if (!manifest) continue
      const spriteFile = sanitizeSpriteFilename(manifest.spritesheetPath)
      if (!spriteFile || !existsSync(join(petDir, spriteFile))) continue
      fallback.push({
        id: dirName,
        displayName:
          typeof manifest.displayName === 'string' && manifest.displayName.trim()
            ? manifest.displayName.trim()
            : dirName,
        description: typeof manifest.description === 'string' ? manifest.description.trim() : '',
        spriteVersion: parseSpriteVersion(manifest),
        spriteUrl: buildSpriteUrl(dirName, spriteFile),
        source: 'builtin',
      })
    }
    return fallback
  }
}
