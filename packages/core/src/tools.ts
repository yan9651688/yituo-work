/**
 * 易拓·Work 4 个极简原子工具：read / write / edit / bash
 * 均带双阈值截断与落盘索引；edit 产出标准 unified diff 与变更首行号供右栏审阅消费。
 *
 * 工业级健壮性：
 * - bash 跨平台：Windows 使用 powershell.exe / cmd.exe + taskkill /T /F；macOS/Linux 使用 /bin/zsh + 进程组清理；
 * - read 自动识别 PNG/JPEG/WEBP/GIF 图片块与二进制文件，绝不返回乱码；
 * - edit 保留 UTF-8 BOM 与 CRLF 行尾、支持轻度智能引号/尾随空白模糊回退匹配、容错 JSON 字符串形式 edits 参数、同路径异步写锁。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatBytes,
  persistTruncatedOutput,
  truncateHead,
  truncateTail,
} from './truncate'
import type { ToolDefinition, UserContentBlock } from './types'

const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024 // 4 MiB

export interface PathResolution {
  absolutePath: string
  relativePath: string
  outsideWorkspace: boolean
}

export function resolveWorkspacePath(cwd: string, rawPath: string): PathResolution {
  const root = resolve(cwd)
  const absolutePath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath)
  const rel = relative(root, absolutePath)
  const outsideWorkspace = rel.startsWith('..') || isAbsolute(rel)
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

async function withPathWriteLock<T>(absolutePath: string, task: () => Promise<T>): Promise<T> {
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
    return await task()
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

function parseEditItems(args: Record<string, unknown>): {
  edits: Array<{ oldText: string; newText: string }>
  parseError?: string
} {
  let rawEdits: unknown = args.edits
  if (typeof rawEdits === 'string') {
    const trimmed = rawEdits.trim()
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        rawEdits = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : null
      } catch (err) {
        return {
          edits: [],
          parseError: `edits 参数为非法 JSON 字符串：${err instanceof Error ? err.message : String(err)}`,
        }
      }
    }
  }

  const edits: Array<{ oldText: string; newText: string }> = []
  if (Array.isArray(rawEdits)) {
    for (const item of rawEdits) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const oldText =
        typeof rec.oldText === 'string'
          ? rec.oldText
          : typeof rec.old_text === 'string'
            ? rec.old_text
            : undefined
      if (oldText !== undefined) {
        const newVal = rec.newText !== undefined ? rec.newText : rec.new_text
        edits.push({
          oldText,
          newText: String(newVal ?? ''),
        })
      }
    }
  } else {
    const singleOld =
      typeof args.oldText === 'string'
        ? args.oldText
        : typeof args.old_text === 'string'
          ? args.old_text
          : undefined
    if (singleOld !== undefined) {
      const singleNew = args.newText !== undefined ? args.newText : args.new_text
      edits.push({
        oldText: singleOld,
        newText: String(singleNew ?? ''),
      })
    }
  }

  return { edits }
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

export interface CoreToolsOptions {
  maxLines?: number
  maxBytes?: number
  defaultBashTimeoutMs?: number
}

export function createCoreTools(options: CoreToolsOptions = {}): ToolDefinition[] {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const defaultBashTimeoutMs = options.defaultBashTimeoutMs ?? 60_000

  const readTool: ToolDefinition = {
    name: 'read',
    label: '读取文件',
    description: '读取工作区文件内容（支持文本 offset/limit 分段读取，自动识别图片与二进制文件）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区或绝对文件路径' },
        offset: { type: 'number', description: '起始行号（从 1 开始，默认 1）' },
        limit: { type: 'number', description: '最多读取行数（默认 2000）' },
      },
      required: ['path'],
    },
    async execute(toolCallId, args, ctx) {
      const rawPath = String(args.path ?? '').trim()
      if (!rawPath) {
        return { content: [{ type: 'text', text: '缺少必填参数 path' }], isError: true }
      }
      const { absolutePath, relativePath } = resolveWorkspacePath(ctx.cwd, rawPath)
      let buf: Buffer
      try {
        buf = await readFile(absolutePath)
      } catch (err) {
        return {
          content: [{ type: 'text', text: `读取文件失败 (${relativePath}): ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }

      // 1. 图片文件识别：返回说明 +（限额内）ImageBlock，非视觉模型由 transformMessages 自动降级
      const imageMime = detectImageMimeFromBuffer(buf)
      if (imageMime) {
        const blocks: UserContentBlock[] = []
        if (buf.length <= MAX_INLINE_IMAGE_BYTES) {
          blocks.push({
            type: 'text',
            text: `[图片文件 ${relativePath}（${imageMime}，${formatBytes(buf.length)}）]`,
          })
          blocks.push({
            type: 'image',
            mimeType: imageMime,
            data: buf.toString('base64'),
          })
        } else {
          blocks.push({
            type: 'text',
            text: `[图片文件 ${relativePath}（${imageMime}，${formatBytes(buf.length)}），体积超过 ${formatBytes(MAX_INLINE_IMAGE_BYTES)} 内联上限，已跳过图像字节]`,
          })
        }
        return {
          content: blocks,
          details: {
            path: relativePath,
            absolutePath,
            isImage: true,
            mimeType: imageMime,
            bytes: buf.length,
            truncated: buf.length > MAX_INLINE_IMAGE_BYTES,
          },
        }
      }

      // 2. 二进制文件保护：返回清晰提示而非乱码
      const binaryType = detectBinaryFileType(buf)
      if (binaryType) {
        return {
          content: [
            {
              type: 'text',
              text: `[二进制文件 ${relativePath}（${binaryType}，${formatBytes(buf.length)}），不可按纯文本直接读取]`,
            },
          ],
          details: {
            path: relativePath,
            absolutePath,
            isBinary: true,
            binaryType,
            bytes: buf.length,
            truncated: false,
          },
        }
      }

      // 3. 纯文本读取与头部截断
      const rawText = buf.toString('utf8')
      const allLines = rawText.split('\n')
      const offset = Math.max(1, Math.floor(Number(args.offset ?? 1) || 1))
      const explicitLimit = args.limit !== undefined ? Math.max(1, Math.floor(Number(args.limit) || maxLines)) : undefined
      const sliced = explicitLimit !== undefined
        ? allLines.slice(offset - 1, offset - 1 + explicitLimit).join('\n')
        : allLines.slice(offset - 1).join('\n')
      const trunc = truncateHead(sliced, { maxLines, maxBytes })

      let output = trunc.content
      let fullOutputPath: string | undefined
      const endLine = offset - 1 + trunc.outputLines
      const remaining = allLines.length - endLine
      const wasTruncated = trunc.truncated || remaining > 0
      if (wasTruncated) {
        if (trunc.truncated) {
          fullOutputPath = persistTruncatedOutput(ctx.artifactDir, 'read', toolCallId, rawText)
        }
        output += `\n\n[已显示第 ${offset}–${endLine} 行，共 ${allLines.length} 行（${formatBytes(trunc.totalBytes)}）`
        if (remaining > 0) output += `；剩余 ${remaining} 行可用 offset=${endLine + 1} 继续读取`
        if (fullOutputPath) output += `；完整副本：${fullOutputPath}`
        output += ']'
      }

      return {
        content: [{ type: 'text', text: output }],
        details: {
          path: relativePath,
          absolutePath,
          totalLines: allLines.length,
          offset,
          outputLines: trunc.outputLines,
          truncated: wasTruncated,
          fullOutputPath,
        },
      }
    },
  }

  const writeTool: ToolDefinition = {
    name: 'write',
    label: '写入文件',
    description: '新建或完整覆盖文件内容，自动创建缺失的父目录。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径' },
        content: { type: 'string', description: '完整文件内容' },
      },
      required: ['path', 'content'],
    },
    async execute(_toolCallId, args, ctx) {
      const rawPath = String(args.path ?? '').trim()
      const nextContent = typeof args.content === 'string' ? args.content : ''
      if (!rawPath) {
        return { content: [{ type: 'text', text: '缺少必填参数 path' }], isError: true }
      }
      const { absolutePath, relativePath } = resolveWorkspacePath(ctx.cwd, rawPath)

      return withPathWriteLock(absolutePath, async () => {
        let before = ''
        let existed = false
        try {
          before = await readFile(absolutePath, 'utf8')
          existed = true
        } catch {
          // 新文件
        }
        try {
          await mkdir(dirname(absolutePath), { recursive: true })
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
    description: '对已有文件执行精确文本替换；支持单次 oldText/newText 或批量 edits 数组，自动保留 UTF-8 BOM 与 CRLF 行尾。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径' },
        oldText: { type: 'string', description: '待替换的精确原文（单处修改时使用）' },
        newText: { type: 'string', description: '替换后的文本（单处修改时使用）' },
        edits: {
          type: 'array',
          description: '多处互不重叠的替换项数组',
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

      const { edits, parseError } = parseEditItems(args)
      if (parseError) {
        return { content: [{ type: 'text', text: parseError }], isError: true }
      }
      if (edits.length === 0) {
        return { content: [{ type: 'text', text: '需要提供 oldText/newText 或非空 edits 数组' }], isError: true }
      }

      const { absolutePath, relativePath } = resolveWorkspacePath(ctx.cwd, rawPath)

      return withPathWriteLock(absolutePath, async () => {
        let rawOriginal: string
        try {
          rawOriginal = await readFile(absolutePath, 'utf8')
        } catch (err) {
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
          if (!oldText) {
            return { content: [{ type: 'text', text: `第 ${i + 1} 项 edit 的 oldText 不能为空` }], isError: true }
          }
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
        await writeFile(absolutePath, finalDiskText, 'utf8')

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
    description: '在工作区目录下执行 shell 命令，支持跨平台、超时与流式截断，超限输出自动落盘返回路径索引。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '待执行的 shell 命令' },
        timeoutMs: { type: 'number', description: '超时时间（毫秒，默认 60000）' },
      },
      required: ['command'],
    },
    async execute(toolCallId, args, ctx) {
      const command = String(args.command ?? '').trim()
      if (!command) {
        return { content: [{ type: 'text', text: '缺少必填参数 command' }], isError: true }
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

        let combined = ''
        let killedByAbort = false
        let killedByTimeout = false
        let settled = false

        const killTree = (): void => {
          if (!child.pid) return
          if (isWindows) {
            try {
              const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
              })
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
            if (!child.pid || child.exitCode !== null) return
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

        const onAbort = (): void => {
          killedByAbort = true
          killTree()
        }
        if (ctx.signal) {
          if (ctx.signal.aborted) {
            onAbort()
          } else {
            ctx.signal.addEventListener('abort', onAbort, { once: true })
          }
        }

        const timer = setTimeout(() => {
          killedByTimeout = true
          killTree()
        }, timeoutMs)

        const appendChunk = (buf: Buffer): void => {
          const text = buf.toString('utf8')
          combined += text
          ctx.onUpdate?.(text)
        }
        child.stdout?.on('data', appendChunk)
        child.stderr?.on('data', appendChunk)

        const finish = (exitCode: number | null, spawnErr?: Error): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          ctx.signal?.removeEventListener('abort', onAbort)
          const durationMs = Math.round(performance.now() - startedAt)

          if (spawnErr) {
            resolvePromise({
              content: [{ type: 'text', text: `命令启动失败: ${spawnErr.message}` }],
              isError: true,
              details: { exitCode: -1, durationMs, command },
            })
            return
          }

          const trunc = truncateTail(combined, { maxLines, maxBytes })
          let fullOutputPath: string | undefined
          let textOut = trunc.content

          if (trunc.truncated) {
            fullOutputPath = persistTruncatedOutput(ctx.artifactDir, 'bash', toolCallId, combined)
            textOut =
              `[输出已按尾部截断，仅保留最后 ${trunc.outputLines}/${trunc.totalLines} 行（${formatBytes(trunc.outputBytes)}/${formatBytes(trunc.totalBytes)}）；完整日志：${fullOutputPath}]\n` +
              textOut
          }

          if (killedByAbort) {
            textOut += (textOut ? '\n' : '') + '[命令已由用户中止]'
          } else if (killedByTimeout) {
            textOut += (textOut ? '\n' : '') + `[命令超时（${timeoutMs}ms）已终止]`
          }

          const isError = killedByAbort || killedByTimeout || (exitCode !== 0 && exitCode !== null)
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
              truncated: trunc.truncated,
              totalLines: trunc.totalLines,
              totalBytes: trunc.totalBytes,
              fullOutputPath,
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
    const rawPath = String(args.path ?? '')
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
    const rawPath = String(args.path ?? '')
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
    const isReadOnlyCmd = /^(ls|pwd|cat|head|tail|wc|rg|grep|find|git\s+(status|diff|log|branch)|node\s+-v|bun\s+-v|npm\s+test|bun\s+run\s+test|npx\s+vitest\s+run)\b/.test(cmd)
    if (mode === 'auto-workspace-write' && isReadOnlyCmd) {
      return { needsApproval: false, reason: '', outsideWorkspace: false }
    }
    return { needsApproval: true, reason: '执行本地终端命令', outsideWorkspace: false }
  }

  return { needsApproval: true, reason: `执行未知工具 ${toolName}`, outsideWorkspace: false }
}
