import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, lstatSync, realpathSync, type BigIntStats, type WriteStream } from 'node:fs'
import { mkdir, open, opendir, readFile, stat, writeFile, type FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { createTwoFilesPatch } from 'diff'
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatBytes,
  persistTruncatedOutput,
  truncateHead,
  truncateTail,
} from './truncate'
import type { ToolDefinition, ToolExecutionContext, ToolExecutionResult, ToolResultMessage, UserContentBlock } from './types'

const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024 // 4 MiB

export interface PathResolution {
  absolutePath: string
  relativePath: string
  outsideWorkspace: boolean
}

function leavesWorkspace(root: string, path: string): boolean {
  const rel = relative(root, path)
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
}

function resolvesOutside(root: string, path: string): boolean {
  if (leavesWorkspace(root, path)) return true
  try {
    let ancestor = path
    while (ancestor !== root && !lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor)
    return leavesWorkspace(realpathSync(root), realpathSync(ancestor))
  } catch {
    return true
  }
}

export function resolveWorkspacePath(cwd: string, rawPath: string): PathResolution {
  const root = resolve(cwd)
  const absolutePath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath)
  const rel = relative(root, absolutePath)
  const outsideWorkspace = resolvesOutside(root, absolutePath)
  return {
    absolutePath,
    relativePath: outsideWorkspace ? absolutePath : rel || '.',
    outsideWorkspace,
  }
}

// ============================================================================
// 同路径异步写锁（防止并发 edit / write 损坏文件）
// ============================================================================

const pathWriteLocks = new Map<string, Promise<void>>()

function normalizeLockKey(absolutePath: string): string {
  const abs = resolve(absolutePath)
  return process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs
}

function cancelledResult(): ToolExecutionResult {
  return { content: [{ type: 'text', text: '操作已取消' }], isError: true, details: { aborted: true } }
}

function unchangedFile(path: string, absolutePath: string): ToolExecutionResult {
  return { content: [{ type: 'text', text: path + ' 内容相同，未改动' }], details: { path, absolutePath, changed: false } }
}

async function withPathWriteLock(
  absolutePath: string,
  signal: AbortSignal | undefined,
  task: () => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  if (signal?.aborted) return cancelledResult()
  const key = normalizeLockKey(absolutePath)
  const previous = pathWriteLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((res) => {
    release = res
  })
  const tail = previous.then(() => current)
  pathWriteLocks.set(key, tail)

  await previous
  try {
    return signal?.aborted ? cancelledResult() : await task()
  } finally {
    release()
    if (pathWriteLocks.get(key) === tail) {
      pathWriteLocks.delete(key)
    }
  }
}

// ============================================================================
// read：图片与二进制魔数探测
// ============================================================================

export function detectImageMimeFromBuffer(buf: Buffer): string | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii')
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'image/gif'
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

export function detectBinaryFileType(buf: Buffer): string | null {
  if (buf.length === 0) return null
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'PDF 文档'
  if (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06))
  ) {
    return 'ZIP 归档'
  }
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return 'GZIP 压缩包'
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) {
    return 'WebAssembly 模块'
  }
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return 'ELF 可执行文件'
  }
  if (
    buf.length >= 4 &&
    ((buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) ||
      (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && buf[3] === 0xcf) ||
      (buf[0] === 0xce && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) ||
      (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe))
  ) {
    return 'Mach-O 二进制文件'
  }
  if (buf.length >= 16 && buf.subarray(0, 16).toString('ascii') === 'SQLite format 3\0') {
    return 'SQLite 数据库'
  }

  const sampleLen = Math.min(buf.length, 8192)
  let suspiciousControls = 0
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!
    if (b === 0x00) return '二进制数据'
    if (b < 0x09 || (b >= 0x0e && b < 0x20 && b !== 0x1b)) {
      suspiciousControls++
    }
  }
  if (sampleLen > 0 && suspiciousControls / sampleLen > 0.1) {
    return '二进制数据'
  }
  return null
}

// ============================================================================
// edit：BOM/CRLF 保留、JSON 字符串参数容错、轻度模糊回退匹配
// ============================================================================

function detectLineEnding(text: string): '\r\n' | '\n' {
  const crlfMatches = text.match(/\r\n/g)
  if (!crlfMatches || crlfMatches.length === 0) return '\n'
  const lfOnly = text.replace(/\r\n/g, '').match(/\n/g)?.length ?? 0
  return crlfMatches.length >= lfOnly ? '\r\n' : '\n'
}

function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function normalizeFuzzyChar(ch: string): string {
  switch (ch) {
    case '\u2018':
    case '\u2019':
    case '\u201A':
    case '\u201B':
      return "'"
    case '\u201C':
    case '\u201D':
    case '\u201E':
    case '\u201F':
      return '"'
    case '\u2010':
    case '\u2011':
    case '\u2012':
    case '\u2013':
    case '\u2014':
    case '\u2212':
      return '-'
    case '\u00A0':
    case '\u2002':
    case '\u2003':
    case '\u2004':
    case '\u2005':
    case '\u2006':
    case '\u2007':
    case '\u2008':
    case '\u2009':
    case '\u200A':
    case '\u202F':
    case '\u205F':
    case '\u3000':
      return ' '
    default:
      return ch
  }
}

function isHorizontalWhitespace(ch: string): boolean {
  const normalized = normalizeFuzzyChar(ch)
  return normalized === ' ' || normalized === '\t'
}

function buildFuzzyIndexMap(lfText: string): { text: string; origIndices: number[] } {
  const chars: string[] = []
  const origIndices: number[] = []
  let lineStart = 0

  while (lineStart <= lfText.length) {
    const nlIdx = lfText.indexOf('\n', lineStart)
    const lineEnd = nlIdx === -1 ? lfText.length : nlIdx

    // 跳过行尾水平空白（含 NBSP / 全角空格）
    let trimmedEnd = lineEnd
    while (trimmedEnd > lineStart && isHorizontalWhitespace(lfText[trimmedEnd - 1]!)) {
      trimmedEnd--
    }
    for (let i = lineStart; i < trimmedEnd; i++) {
      chars.push(normalizeFuzzyChar(lfText[i]!))
      origIndices.push(i)
    }
    if (nlIdx !== -1) {
      chars.push('\n')
      origIndices.push(nlIdx)
      lineStart = nlIdx + 1
    } else {
      break
    }
  }

  return { text: chars.join(''), origIndices }
}

interface MatchSpan {
  start: number
  end: number
  fuzzy: boolean
}

function findUniqueEditMatch(
  docLf: string,
  oldLf: string,
): { ok: true; span: MatchSpan } | { ok: false; reason: 'not_found' | 'ambiguous' } {
  const exactIdx = docLf.indexOf(oldLf)
  if (exactIdx !== -1) {
    if (docLf.indexOf(oldLf, exactIdx + 1) !== -1) {
      return { ok: false, reason: 'ambiguous' }
    }
    return {
      ok: true,
      span: { start: exactIdx, end: exactIdx + oldLf.length, fuzzy: false },
    }
  }

  // 精确匹配未命中时，启用轻度模糊回退（智能引号 / Unicode 短横线 / 特殊空格 / 行尾空白）
  const fuzzyDoc = buildFuzzyIndexMap(docLf)
  const fuzzyOld = buildFuzzyIndexMap(oldLf).text
  if (!fuzzyOld) {
    return { ok: false, reason: 'not_found' }
  }
  const fuzzyIdx = fuzzyDoc.text.indexOf(fuzzyOld)
  if (fuzzyIdx === -1) {
    return { ok: false, reason: 'not_found' }
  }
  if (fuzzyDoc.text.indexOf(fuzzyOld, fuzzyIdx + 1) !== -1) {
    return { ok: false, reason: 'ambiguous' }
  }

  const start = fuzzyDoc.origIndices[fuzzyIdx]!
  const lastOrig = fuzzyDoc.origIndices[fuzzyIdx + fuzzyOld.length - 1]!
  let end = lastOrig + 1

  // 若匹配止于逻辑行尾，顺带覆盖该行被忽略的尾随空白，避免替换后残留孤立空格
  const nextFuzzyIdx = fuzzyIdx + fuzzyOld.length
  const endsAtLineBoundary = nextFuzzyIdx >= fuzzyDoc.text.length || fuzzyDoc.text[nextFuzzyIdx] === '\n'
  if (endsAtLineBoundary) {
    while (end < docLf.length && docLf[end] !== '\n' && isHorizontalWhitespace(docLf[end]!)) {
      end++
    }
  }

  return { ok: true, span: { start, end, fuzzy: true } }
}

export function parseEditItems(args: Record<string, unknown>): Array<{ oldText: string; newText: string }> | string {
  let items = args.edits === undefined ? [args] : args.edits
  if (typeof items === 'string') {
    try {
      const parsed: unknown = JSON.parse(items)
      items = Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      return 'edits 需要有效的 JSON'
    }
  }
  if (!Array.isArray(items) || !items.length) return '请提供非空 edits 数组'

  const edits = []
  for (const [index, item] of items.entries()) {
    const oldText = item?.oldText === undefined ? item?.old_text : item.oldText
    const newText = item?.newText === undefined ? item?.new_text : item.newText
    if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string') {
      return `第 ${index + 1} 项需要非空 oldText 和字符串 newText`
    }
    edits.push({ oldText, newText })
  }
  return edits
}

// ============================================================================
// bash：跨平台 Shell 解析与进程树清理
// ============================================================================

export interface BashSpawnSpec {
  shell: string
  args: string[]
  detached: boolean
  windowsHide: boolean
}

export function resolveBashSpawnSpec(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): BashSpawnSpec {
  if (platform === 'win32') {
    if (env.YITUO_WIN_SHELL?.toLowerCase() === 'cmd') {
      return {
        shell: env.COMSPEC || 'cmd.exe',
        args: ['/d', '/s', '/c', command],
        detached: false,
        windowsHide: true,
      }
    }
    return {
      shell: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', command],
      detached: false,
      windowsHide: true,
    }
  }

  const shell =
    env.SHELL ||
    (platform === 'darwin' || existsSync('/bin/zsh')
      ? '/bin/zsh'
      : existsSync('/bin/bash')
        ? '/bin/bash'
        : '/bin/sh')
  return {
    shell,
    args: ['-lc', command],
    detached: true,
    windowsHide: false,
  }
}

function captureCommandOutput(
  streams: Readable[],
  ctx: ToolExecutionContext,
  toolCallId: string,
  maxLines: number,
  maxBytes: number,
) {
  let tail = ''
  let totalLines = 1
  let totalBytes = 0
  let log: WriteStream | undefined
  let saved: Promise<string | undefined> | undefined
  const resume = () => streams.forEach(stream => stream.resume())

  const append = (chunk: string) => {
    if (ctx.signal?.aborted) return
    totalBytes += Buffer.byteLength(chunk)
    for (let i = chunk.indexOf('\n'); i !== -1; i = chunk.indexOf('\n', i + 1)) totalLines++

    if (!saved && (totalBytes > maxBytes || totalLines > maxLines)) {
      try {
        const path = persistTruncatedOutput(ctx.artifactDir, 'bash', toolCallId, tail)
        log = createWriteStream(path, { flags: 'a' })
        log.on('drain', resume)
        saved = finished(log).then(() => path, () => {
          resume()
          return undefined
        })
      } catch {
        saved = Promise.resolve(undefined)
      }
    }
    if (log && !log.destroyed && !log.write(chunk)) {
      for (const stream of streams) stream.pause()
    }
    tail = (tail + chunk).slice(-maxBytes)
    ctx.onUpdate?.(chunk)
  }
  for (const stream of streams) stream.setEncoding('utf8').on('data', append)

  return async () => {
    log?.end()
    const fullOutputPath = await saved
    const { content } = truncateTail(tail, { maxLines, maxBytes })
    const truncated = saved !== undefined
    const note = fullOutputPath ? `完整日志 ${fullOutputPath}` : '日志保存失败'
    const text = truncated ? `[已截断，${note}]\n${content}` : content
    return { text, truncated, totalLines, totalBytes, fullOutputPath }
  }
}

export interface CoreToolsOptions {
  maxLines?: number
  maxBytes?: number
  defaultBashTimeoutMs?: number
  readHistory?: readonly ToolResultMessage[]
}

function outputLimit(value: number | undefined, fallback: number): number {
  return value && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback
}

async function readRange(file: FileHandle, position: number, length: number, signal?: AbortSignal) {
  const bytes = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(bytes, read, length - read, position + read)
    if (!bytesRead) break
    read += bytesRead
  }
  signal?.throwIfAborted()
  return bytes.subarray(0, read)
}

async function readPage(
  file: FileHandle, size: number, first: Buffer, offset: number, byteOffset: number, maxBytes: number,
  signal?: AbortSignal,
) {
  let line = 1
  let position = 0
  let skip = byteOffset
  let buffer = first
  while (buffer.length > 0) {
    signal?.throwIfAborted()
    let index = 0
    while (line < offset) {
      const end = buffer.indexOf(10, index)
      if (end < 0) break
      line++
      index = end + 1
    }
    if (line === offset) {
      const end = buffer.indexOf(10, index)
      if (end >= 0 && skip > end - index) throw new Error('byteOffset 超出本行')
      if (skip <= buffer.length - index) {
        const start = index + skip
        const remaining = size - position - start
        const length = Math.min(maxBytes + 1, remaining)
        const page = start + length <= buffer.length ? buffer.subarray(start, start + length) :
          await readRange(file, position + start, length, signal)
        if (byteOffset && page.length && (page[0]! & 0xc0) === 0x80) throw new Error('byteOffset 落在字符中间')
        return { page, last: page.length >= remaining, line }
      }
      skip -= buffer.length - index
    }
    position += buffer.length
    if (position >= size) break
    buffer = await readRange(file, position, Math.min(first.length, size - position), signal)
  }
  if (skip) throw new Error('byteOffset 超出本行')
  return { page: Buffer.alloc(0), last: true, line }
}

function fileRevision(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/')
}

async function readDirectory(
  path: PathResolution, args: Record<string, unknown>, maxLines: number, maxBytes: number, signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  if (Number(args.byteOffset)) throw new Error('目录仅支持按行续读')
  const offset = Math.max(1, Math.floor(Number(args.offset) || 1))
  const limit = Math.max(1, Math.min(maxLines, Math.floor(Number(args.limit) || maxLines)))
  const names: string[] = []
  let bytes = 0
  let index = 0
  let nextOffset: number | undefined
  for await (const item of await opendir(path.absolutePath)) {
    signal?.throwIfAborted()
    if (++index < offset) continue
    const name = /[\u0000-\u001f\u007f]|^\s|\s$|@$/.test(item.name) ? JSON.stringify(item.name) : item.name
    const line = name + (item.isDirectory() ? '/' : item.isSymbolicLink() ? '@' : '')
    const size = Buffer.byteLength(line) + (names.length ? 1 : 0)
    if (names.length >= limit || bytes + size > maxBytes) {
      if (!names.length) throw new Error('单个名称超过读取上限')
      nextOffset = index
      break
    }
    names.push(line)
    bytes += size
  }
  let text = names.join('\n') || (index ? '[目录末尾]' : '[空目录]')
  if (nextOffset) text += '\n\n[续读 offset=' + nextOffset + ']'
  return {
    content: [{ type: 'text', text }],
    details: { path: path.relativePath, absolutePath: path.absolutePath, directory: true, offset,
      outputLines: names.length, truncated: !!nextOffset, nextOffset },
  }
}

async function readToolFile(
  file: FileHandle, path: PathResolution, size: number, args: Record<string, unknown>,
  maxLines: number, maxBytes: number, signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const first = await readRange(file, 0, Math.min(size, 64 * 1024), signal)
  const { relativePath, absolutePath } = path
  const details = { path: relativePath, absolutePath, bytes: size }
  const mimeType = detectImageMimeFromBuffer(first)
  if (mimeType) {
    const truncated = size > MAX_INLINE_IMAGE_BYTES
    const note = truncated ? '，已跳过超出上限的图像字节' : ''
    const content: UserContentBlock[] = [
      { type: 'text', text: '[图片文件 ' + relativePath + '（' + mimeType + '，' + formatBytes(size) + '）' + note + ']' },
    ]
    if (!truncated) {
      const image = first.length === size ? first : await readRange(file, 0, size, signal)
      content.push({ type: 'image', mimeType, data: image.toString('base64') })
    }
    return { content, details: { ...details, isImage: true, mimeType, truncated } }
  }
  const binaryType = detectBinaryFileType(first)
  if (binaryType) {
    return {
      content: [{ type: 'text', text: '[二进制文件 ' + relativePath + '（' + binaryType + '，' + formatBytes(size) + '），不可直接读取]' }],
      details: { ...details, isBinary: true, binaryType, truncated: false },
    }
  }
  const offset = Math.max(1, Math.floor(Number(args.offset) || 1))
  const limit = Math.max(1, Math.min(maxLines, Math.floor(Number(args.limit) || maxLines)))
  const byteOffset = Math.max(0, Math.floor(Number(args.byteOffset) || 0))
  const { page, last, line } = await readPage(file, size, first, offset, byteOffset, maxBytes, signal)
  const result = truncateHead(page, { maxLines: limit, maxBytes })
  const partial = result.outputBytes < page.length && page[result.outputBytes] !== 10
  const stalled = partial && !result.outputBytes
  const truncated = result.truncated || !last
  const nextOffset = partial ? offset : offset + result.outputLines
  const nextByteOffset = partial ? byteOffset + result.outputBytes : 0
  let text = result.content
  if (stalled) text += '\n\n[单字符超过读取上限]'
  else if (truncated) {
    const continuation = partial ? ' byteOffset=' + nextByteOffset : ''
    text += '\n\n[续读 offset=' + nextOffset + continuation + ']'
  }
  return {
    content: [{ type: 'text', text }],
    details: {
      ...details, offset, byteOffset, truncated, outputLines: result.outputLines,
      totalLines: last ? line - 1 + result.totalLines : undefined,
      nextOffset: truncated && !stalled ? nextOffset : undefined,
      nextByteOffset: partial && !stalled ? nextByteOffset : undefined,
      fullOutputPath: truncated ? absolutePath : undefined,
    },
  }
}

export function createCoreTools(options: CoreToolsOptions = {}): ToolDefinition[] {
  const maxLines = outputLimit(options.maxLines, DEFAULT_MAX_LINES)
  const maxBytes = outputLimit(options.maxBytes, DEFAULT_MAX_BYTES)
  const defaultBashTimeoutMs = options.defaultBashTimeoutMs ?? 60_000

  const pendingPages = new Map<string, string>()
  for (const read of options.readHistory ?? []) {
    const { absolutePath, revision } = read.details ?? {}
    if (read.toolName !== 'read' || read.isError || typeof absolutePath !== 'string') continue
    if (typeof revision === 'string') pendingPages.set(absolutePath, revision)
    else pendingPages.delete(absolutePath)
  }

  const readTool: ToolDefinition = {
    name: 'read',
    label: '读取文件',
    description: '读文本、图片或列目录（. 为当前目录），按提示续读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'number', description: '起始行，从 1 计' },
        limit: { type: 'number', description: '行数上限' },
        byteOffset: { type: 'number', description: '行内跳过的字节数' },
      },
      required: ['path'],
    },
    async execute(_toolCallId, args, ctx) {
      const rawPath = String(args.path ?? '').trim()
      if (!rawPath) return { content: [{ type: 'text', text: '缺少必填参数 path' }], isError: true }
      const path = resolveWorkspacePath(ctx.cwd, rawPath)
      let file: FileHandle | undefined
      try {
        ctx.signal?.throwIfAborted()
        const info = await stat(path.absolutePath, { bigint: true })
        if (!info.isFile() && !info.isDirectory()) throw new Error('请选择普通文件或目录')
        const revision = fileRevision(info)
        const previous = pendingPages.get(path.absolutePath)
        const continuation = Number(args.offset) > 1 || Number(args.byteOffset) > 0
        if (continuation && previous && previous !== revision) throw new Error('文件已变化，请从第 1 行重新读取')
        let result: ToolExecutionResult
        if (info.isDirectory()) {
          result = await readDirectory(path, args, maxLines, maxBytes, ctx.signal)
        } else {
          file = await open(path.absolutePath, 'r')
          if (fileRevision(await file.stat({ bigint: true })) !== revision) throw new Error('文件已变化，请重新读取')
          result = await readToolFile(file, path, Number(info.size), args, maxLines, maxBytes, ctx.signal)
        }
        const current = await stat(path.absolutePath, { bigint: true })
        if (fileRevision(current) !== revision) throw new Error('文件已变化，请从第 1 行重新读取')
        if (result.details?.nextOffset) {
          result.details.revision = revision
          pendingPages.set(path.absolutePath, revision)
        } else {
          pendingPages.delete(path.absolutePath)
        }
        return result
      } catch (err) {
        if (ctx.signal?.aborted) return cancelledResult()
        const reason = err instanceof Error ? err.message : String(err)
        return { content: [{ type: 'text', text: '读取文件失败 (' + path.relativePath + '): ' + reason }], isError: true }
      } finally {
        await file?.close()
      }
    },
  }

  const writeTool: ToolDefinition = {
    name: 'write',
    label: '写入文件',
    description: '新建或覆盖整个文件。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
    async execute(_toolCallId, args, ctx) {
      const rawPath = String(args.path ?? '').trim()
      const nextContent = args.content
      if (typeof nextContent !== 'string') {
        return { content: [{ type: 'text', text: '请提供字符串 content' }], isError: true }
      }
      if (!rawPath) {
        return { content: [{ type: 'text', text: '缺少必填参数 path' }], isError: true }
      }
      const { absolutePath, relativePath } = resolveWorkspacePath(ctx.cwd, rawPath)

      return withPathWriteLock(absolutePath, ctx.signal, async () => {
        let before = ''
        let existed = false
        try {
          try {
            before = await readFile(absolutePath, { encoding: 'utf8', signal: ctx.signal })
            existed = true
          } catch (err) {
            if (ctx.signal?.aborted) return cancelledResult()
            if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err
            await mkdir(dirname(absolutePath), { recursive: true })
          }
          if (ctx.signal?.aborted) return cancelledResult()
          if (existed && before === nextContent) return unchangedFile(relativePath, absolutePath)
          await writeFile(absolutePath, nextContent, 'utf8')
        } catch (err) {
          return {
            content: [{ type: 'text', text: `写入文件失败 (${relativePath}): ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          }
        }

        const patch = createTwoFilesPatch(
          existed ? `a/${relativePath}` : '/dev/null',
          `b/${relativePath}`,
          normalizeToLf(before),
          normalizeToLf(nextContent),
          '',
          '',
          { context: 3 },
        )
        const bytes = Buffer.byteLength(nextContent, 'utf8')
        const lines = nextContent.split('\n').length

        return {
          content: [{ type: 'text', text: `已写入 ${relativePath}（${lines} 行，${formatBytes(bytes)}）` }],
          details: {
            path: relativePath,
            absolutePath,
            created: !existed,
            changed: true,
            lines,
            bytes,
            patch,
            firstChangedLine: 1,
          },
        }
      })
    },
  }

  const editTool: ToolDefinition = {
    name: 'edit',
    label: '精确修改',
    description: '替换唯一原文，传 oldText 和 newText，或批量 edits。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string' },
              newText: { type: 'string' },
            },
            required: ['oldText', 'newText'],
          },
        },
      },
      required: ['path'],
    },
    async execute(_toolCallId, args, ctx) {
      const rawPath = String(args.path ?? '').trim()
      if (!rawPath) {
        return { content: [{ type: 'text', text: '缺少必填参数 path' }], isError: true }
      }

      const edits = parseEditItems(args)
      if (typeof edits === 'string') {
        return { content: [{ type: 'text', text: edits }], isError: true }
      }

      const { absolutePath, relativePath } = resolveWorkspacePath(ctx.cwd, rawPath)

      return withPathWriteLock(absolutePath, ctx.signal, async () => {
        let rawOriginal: string
        try {
          rawOriginal = await readFile(absolutePath, { encoding: 'utf8', signal: ctx.signal })
        } catch (err) {
          if (ctx.signal?.aborted) return cancelledResult()
          return {
            content: [{ type: 'text', text: `读取待修改文件失败 (${relativePath}): ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          }
        }

        const hasBom = rawOriginal.startsWith('\uFEFF')
        const withoutBom = hasBom ? rawOriginal.slice(1) : rawOriginal
        const lineEnding = detectLineEnding(withoutBom)
        const originalLf = normalizeToLf(withoutBom)

        let updatedLf = originalLf
        let firstChangedLine: number | undefined
        let usedFuzzyMatch = false

        for (let i = 0; i < edits.length; i++) {
          const { oldText, newText } = edits[i]!
          const oldLf = normalizeToLf(oldText)
          const newLf = normalizeToLf(newText)
          const match = findUniqueEditMatch(updatedLf, oldLf)
          if (!match.ok) {
            if (match.reason === 'ambiguous') {
              return {
                content: [{ type: 'text', text: `第 ${i + 1} 项 oldText 在 ${relativePath} 中匹配到多处，请补充上下文使其唯一` }],
                isError: true,
              }
            }
            return {
              content: [{ type: 'text', text: `未在 ${relativePath} 中找到第 ${i + 1} 项 oldText 精确匹配` }],
              isError: true,
            }
          }

          if (match.span.fuzzy) usedFuzzyMatch = true
          const lineNum = updatedLf.slice(0, match.span.start).split('\n').length
          if (firstChangedLine === undefined || lineNum < firstChangedLine) {
            firstChangedLine = lineNum
          }
          updatedLf = updatedLf.slice(0, match.span.start) + newLf + updatedLf.slice(match.span.end)
        }

        const restoredLineEnding = lineEnding === '\r\n' ? updatedLf.replace(/\n/g, '\r\n') : updatedLf
        const finalDiskText = hasBom ? `\uFEFF${restoredLineEnding}` : restoredLineEnding
        if (ctx.signal?.aborted) return cancelledResult()
        if (updatedLf === originalLf) return unchangedFile(relativePath, absolutePath)
        try {
          await writeFile(absolutePath, finalDiskText, 'utf8')
        } catch (err) {
          return {
            content: [{ type: 'text', text: `修改文件失败 (${relativePath}): ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          }
        }

        const patch = createTwoFilesPatch(`a/${relativePath}`, `b/${relativePath}`, originalLf, updatedLf, '', '', {
          context: 3,
        })

        return {
          content: [
            {
              type: 'text',
              text: `已修改 ${relativePath}（${edits.length} 处替换，起始行 L${firstChangedLine ?? 1}${usedFuzzyMatch ? '，含模糊空白/引号匹配' : ''}）`,
            },
          ],
          details: {
            path: relativePath,
            absolutePath,
            editCount: edits.length,
            changed: true,
            firstChangedLine: firstChangedLine ?? 1,
            patch,
            preservedBom: hasBom,
            preservedLineEnding: lineEnding === '\r\n' ? 'CRLF' : 'LF',
            fuzzyMatched: usedFuzzyMatch,
          },
        }
      })
    },
  }

  const bashTool: ToolDefinition = {
    name: 'bash',
    label: '终端命令',
    description: '在工作区执行命令，长输出留尾并存档。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['command'],
    },
    async execute(toolCallId, args, ctx) {
      const command = String(args.command ?? '').trim()
      if (!command) {
        return { content: [{ type: 'text', text: '缺少必填参数 command' }], isError: true }
      }
      if (ctx.signal?.aborted) {
        return {
          ...cancelledResult(),
          details: { command, exitCode: 130, aborted: true, timedOut: false, durationMs: 0 },
        }
      }
      const timeoutMs = Math.max(1000, Math.min(600_000, Number(args.timeoutMs ?? defaultBashTimeoutMs) || defaultBashTimeoutMs))
      const startedAt = performance.now()
      const isWindows = process.platform === 'win32'
      const spawnSpec = resolveBashSpawnSpec(command)

      return new Promise((resolvePromise) => {
        const child = spawn(spawnSpec.shell, spawnSpec.args, {
          cwd: ctx.cwd,
          detached: spawnSpec.detached,
          windowsHide: spawnSpec.windowsHide,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PAGER: 'cat' },
        })

        const finishOutput = captureCommandOutput([child.stdout, child.stderr], ctx, toolCallId, maxLines, maxBytes)
        let stopped: 'abort' | 'timeout' | undefined
        let settled = false

        const killTree = (): void => {
          if (!child.pid) return
          if (isWindows) {
            try {
              const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
              })
              killer.on('error', () => child.kill())
              killer.unref()
            } catch {
              try {
                child.kill()
              } catch {
                // ignore
              }
            }
            return
          }

          try {
            process.kill(-child.pid, 'SIGTERM')
          } catch {
            try {
              child.kill('SIGTERM')
            } catch {
              // ignore
            }
          }
          setTimeout(() => {
            if (!child.pid || settled) return
            try {
              process.kill(-child.pid, 'SIGKILL')
            } catch {
              try {
                child.kill('SIGKILL')
              } catch {
                // ignore
              }
            }
          }, 500).unref()
        }

        const stop = (reason: 'abort' | 'timeout') => {
          if (stopped || settled) return
          stopped = reason
          killTree()
        }
        const onAbort = () => stop('abort')
        ctx.signal?.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => stop('timeout'), timeoutMs)

        const finish = async (exitCode: number | null, spawnErr?: Error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          ctx.signal?.removeEventListener('abort', onAbort)
          const durationMs = Math.round(performance.now() - startedAt)
          const { text, ...output } = await finishOutput()

          if (spawnErr) {
            resolvePromise({
              content: [{ type: 'text', text: `命令启动失败: ${spawnErr.message}` }],
              isError: true,
              details: { exitCode: -1, durationMs, command },
            })
            return
          }

          const killedByAbort = stopped === 'abort'
          const killedByTimeout = stopped === 'timeout'
          let textOut = text
          if (killedByAbort) {
            textOut += (textOut ? '\n' : '') + '[命令已由用户中止]'
          } else if (killedByTimeout) {
            textOut += (textOut ? '\n' : '') + `[命令超时（${timeoutMs}ms）已终止]`
          }

          const isError = killedByAbort || killedByTimeout || exitCode !== 0
          if (!textOut.trim()) {
            textOut = isError ? `命令执行失败（exit=${exitCode ?? 'null'}）` : '(无输出)'
          }

          resolvePromise({
            content: [{ type: 'text', text: textOut }],
            isError,
            details: {
              command,
              exitCode: exitCode ?? (killedByAbort ? 130 : killedByTimeout ? 124 : 1),
              durationMs,
              ...output,
              aborted: killedByAbort,
              timedOut: killedByTimeout,
            },
          })
        }

        child.on('error', (err) => finish(null, err))
        child.on('close', (code) => finish(code))
      })
    },
  }

  return [readTool, writeTool, editTool, bashTool]
}

/** 依据审批档位判断某次工具调用是否必须弹窗/人工审批 */
export function evaluateToolApproval(
  mode: 'ask-write-and-bash' | 'auto-workspace-write' | 'auto-all',
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
): { needsApproval: boolean; reason: string; outsideWorkspace: boolean } {
  if (toolName === 'read') {
    const rawPath = String(args.path ?? '').trim()
    const { outsideWorkspace } = rawPath ? resolveWorkspacePath(cwd, rawPath) : { outsideWorkspace: false }
    if (outsideWorkspace && mode !== 'auto-all') {
      return { needsApproval: true, reason: '读取工作区外部文件', outsideWorkspace: true }
    }
    return { needsApproval: false, reason: '', outsideWorkspace }
  }

  if (mode === 'auto-all') {
    return { needsApproval: false, reason: '', outsideWorkspace: false }
  }

  if (toolName === 'write' || toolName === 'edit') {
    const rawPath = String(args.path ?? '').trim()
    const { outsideWorkspace } = rawPath ? resolveWorkspacePath(cwd, rawPath) : { outsideWorkspace: false }
    if (outsideWorkspace) {
      return { needsApproval: true, reason: '修改工作区外部文件', outsideWorkspace: true }
    }
    if (mode === 'ask-write-and-bash') {
      return { needsApproval: true, reason: '写入本地文件', outsideWorkspace: false }
    }
    return { needsApproval: false, reason: '', outsideWorkspace: false }
  }

  if (toolName === 'bash') {
    const cmd = String(args.command ?? '').trim()
    const isDestructive = /\b(rm\s+-rf|sudo|mkfs|dd\s+if=|git\s+push\s+--force|git\s+reset\s+--hard|chmod\s+-R|chown)\b/.test(cmd)
    if (isDestructive) {
      return { needsApproval: true, reason: '包含高危终端命令', outsideWorkspace: false }
    }
    const isReadOnlyCmd = /^(?:ls|pwd|git (?:status|diff)|node -v|bun -v)$/.test(cmd)
    if (mode === 'auto-workspace-write' && isReadOnlyCmd) {
      return { needsApproval: false, reason: '', outsideWorkspace: false }
    }
    return { needsApproval: true, reason: '执行本地终端命令', outsideWorkspace: false }
  }

  return { needsApproval: true, reason: `执行未知工具 ${toolName}`, outsideWorkspace: false }
}
