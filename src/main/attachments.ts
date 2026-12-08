/**
 * 易拓·Work 附件安全落盘、图片智能缩放与 PDF 文本提取服务
 *
 * 职责与安全边界：
 * - 零新增 npm 依赖，纯 Node.js + Electron nativeImage（macOS 上按需调用系统 PDFKit / sips 兜底，零 shell 注入）
 * - 按会话隔离落盘到 userData/attachments/<safeThreadId>/（权限 0o700），内容哈希去重
 * - 严格魔数校验（防伪造扩展名）、体积上限、路径穿越与符号链接防护
 * - 图片长边超 1568px 等比缩放，超限自动压缩 JPEG 88% 确保绝不触发上游 5MB 限制
 * - 文本与 PDF 超 8KB 截断前 2KB 预览并保留完整磁盘路径，供模型 read 工具按需分段读取
 */

import { dialog, nativeImage, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { inflateRawSync, inflateSync } from 'node:zlib'
import { estimateTextTokens, type AttachmentRef } from '@yituo-work/core'

const execFileAsync = promisify(execFile)

export const ATTACHMENT_PROTOCOL_SCHEME = 'yituo-att'
export const THREAD_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
const ATTACHMENT_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024
const MAX_IMAGE_PNG_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_FINAL_BYTES = 4_800_000
const MAX_IMAGE_EDGE_PX = 1568
const MAX_TEXT_BYTES = 10 * 1024 * 1024
const MAX_PDF_BYTES = 20 * 1024 * 1024
const MAX_BATCH_FILES = 20
const INLINE_TEXT_LIMIT_BYTES = 8 * 1024
const PREVIEW_TEXT_LIMIT_BYTES = 2 * 1024
const MAX_PDF_INFLATE_BYTES = 16 * 1024 * 1024

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const KNOWN_BINARY_EXTENSIONS = new Set([
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.dmg',
  '.pkg',
  '.app',
  '.iso',
  '.wasm',
  '.mp3',
  '.wav',
  '.flac',
  '.aac',
  '.ogg',
  '.m4a',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.eot',
  '.ico',
  '.icns',
  '.psd',
  '.ai',
  '.sketch',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.sqlite',
  '.db',
  '.class',
  '.jar',
  '.o',
  '.a',
  '.pyc',
])

const TEXT_MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.mdx': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.sql': 'application/sql',
  '.toml': 'application/toml',
}

export interface IngestBufferInput {
  name: string
  mimeType: string
  bytes: Uint8Array
}

interface ImageFormatInfo {
  kind: 'png' | 'jpeg' | 'webp' | 'gif'
  ext: string
  mimeType: string
}

interface PdfExtractionResult {
  text: string
  pageCount?: number
  hasComplexFonts?: boolean
}

const JXA_PDF_SCRIPT = `
ObjC.import('PDFKit');
ObjC.import('Foundation');
function run(argv) {
  var p = argv[0];
  if (!p) return '';
  var url = $.NSURL.fileURLWithPath($(p));
  var doc = $.PDFDocument.alloc.initWithURL(url);
  if (!doc || doc.isNil()) return '';
  var pages = Number(doc.pageCount);
  var parts = [];
  var limit = Math.min(pages, 200);
  for (var i = 0; i < limit; i++) {
    var page = doc.pageAtIndex(i);
    if (!page || page.isNil()) continue;
    var s = page.string;
    if (!s || s.isNil()) continue;
    var text = ObjC.unwrap(s);
    if (text && text.trim()) {
      parts.push(pages > 1 ? '--- Page ' + (i + 1) + ' ---\\n' + text.trim() : text.trim());
    }
  }
  return JSON.stringify({ pageCount: pages, text: parts.join('\\n\\n') });
}
`.trim()

const PY_PDF_SCRIPT = `
import json, sys
try:
    import Quartz
    from Foundation import NSURL
    url = NSURL.fileURLWithPath_(sys.argv[1])
    doc = Quartz.PDFDocument.alloc().initWithURL_(url)
    if doc:
        pages = int(doc.pageCount())
        parts = []
        for i in range(min(pages, 200)):
            page = doc.pageAtIndex_(i)
            text = (page.string() if page else "") or ""
            text = text.strip()
            if text:
                parts.append((f"--- Page {i + 1} ---\\n" if pages > 1 else "") + text)
        print(json.dumps({"pageCount": pages, "text": "\\n\\n".join(parts)}, ensure_ascii=False))
except Exception:
    pass
`.trim()

/** 受控预览协议 Content-Type（非光栅图片/PDF 一律按 text/plain 防 XSS） */
export function getAttachmentContentType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    case '.pdf':
      return 'application/pdf'
    default:
      return 'text/plain; charset=utf-8'
  }
}

function sha256Hex16(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 16)
}

function toBuffer(raw: Uint8Array | ArrayBuffer | Buffer): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw)
  }
  throw new Error('无效的附件数据')
}

function sanitizeDisplayName(rawName: string, fallbackExt: string): string {
  const cleaned = basename(String(rawName || '').trim().replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
  if (cleaned && cleaned !== '.' && cleaned !== '..') {
    return cleaned.slice(0, 160)
  }
  return `attachment${fallbackExt}`
}

function sanitizeStorageExt(rawName: string, fallbackExt: string): string {
  const ext = extname(rawName).toLowerCase()
  if (/^\.[a-z0-9]{1,10}$/.test(ext)) {
    return ext
  }
  return fallbackExt
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  // 二分查找最大不超 maxBytes 的字符前缀，再避免切半代理对
  let lo = 0
  let hi = Math.min(text.length, maxBytes)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1
    }
  }
  const sliced = text.slice(0, lo)
  const lastNewline = sliced.lastIndexOf('\n')
  if (lastNewline > sliced.length * 0.7) {
    return sliced.slice(0, lastNewline)
  }
  return sliced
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

function detectImageFormat(buf: Buffer): ImageFormatInfo | null {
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
    return { kind: 'png', ext: '.png', mimeType: 'image/png' }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: 'jpeg', ext: '.jpg', mimeType: 'image/jpeg' }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { kind: 'webp', ext: '.webp', mimeType: 'image/webp' }
  }
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii')
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return { kind: 'gif', ext: '.gif', mimeType: 'image/gif' }
    }
  }
  return null
}

function isPdfMagic(buf: Buffer): boolean {
  if (buf.length < 5) return false
  const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1')
  return head.includes('%PDF-')
}

function probeImageDimensions(
  buf: Buffer,
  kind: ImageFormatInfo['kind'],
): { width: number; height: number } | null {
  try {
    if (kind === 'png' && buf.length >= 24) {
      const width = buf.readUInt32BE(16)
      const height = buf.readUInt32BE(20)
      if (width > 0 && height > 0) return { width, height }
    }
    if (kind === 'gif' && buf.length >= 10) {
      const width = buf.readUInt16LE(6)
      const height = buf.readUInt16LE(8)
      if (width > 0 && height > 0) return { width, height }
    }
    if (kind === 'jpeg' && buf.length >= 4) {
      let offset = 2
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset++
          continue
        }
        while (offset < buf.length && buf[offset] === 0xff) offset++
        if (offset >= buf.length) break
        const marker = buf[offset]!
        offset++
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
          continue
        }
        if (offset + 2 > buf.length) break
        const segLen = buf.readUInt16BE(offset)
        if (segLen < 2 || offset + segLen > buf.length) break
        if (
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc
        ) {
          if (offset + 7 <= buf.length) {
            const height = buf.readUInt16BE(offset + 3)
            const width = buf.readUInt16BE(offset + 5)
            if (width > 0 && height > 0) return { width, height }
          }
          break
        }
        offset += segLen
      }
    }
    if (kind === 'webp' && buf.length >= 30) {
      const chunk = buf.subarray(12, 16).toString('ascii')
      if (chunk === 'VP8X') {
        const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16))
        const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16))
        if (width > 0 && height > 0) return { width, height }
      } else if (chunk === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21)
        const width = (bits & 0x3fff) + 1
        const height = ((bits >> 14) & 0x3fff) + 1
        if (width > 0 && height > 0) return { width, height }
      } else if (chunk === 'VP8 ' && buf.length >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff
        const height = buf.readUInt16LE(28) & 0x3fff
        if (width > 0 && height > 0) return { width, height }
      }
    }
  } catch {
    // 忽略头解析异常，回退默认 token 估算
  }
  return null
}

function estimateImageTokens(width?: number, height?: number): number {
  if (width && height && width > 0 && height > 0) {
    return Math.max(400, Math.min(2400, Math.ceil((width * height) / 750) + 85))
  }
  return 1200
}

function assertValidTextBuffer(buf: Buffer): string {
  const sampleLen = Math.min(buf.length, 4096)
  let suspiciousControls = 0
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!
    if (b === 0x00) {
      throw new Error('暂不支持二进制文件，请选择图片、PDF 或纯文本/代码文件')
    }
    if ((b < 0x09 || (b > 0x0d && b < 0x20)) && b !== 0x1b) {
      suspiciousControls++
    }
  }
  if (sampleLen > 0 && suspiciousControls / sampleLen > 0.1) {
    throw new Error('暂不支持二进制文件，请选择图片、PDF 或纯文本/代码文件')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    throw new Error('仅支持 UTF-8 编码的文本或代码文件')
  }
}

function decodePdfLiteralString(raw: string): string {
  const bytes: number[] = []
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch !== '\\') {
      bytes.push(raw.charCodeAt(i) & 0xff)
      continue
    }
    i++
    if (i >= raw.length) break
    const next = raw[i]!
    if (next === 'n') bytes.push(0x0a)
    else if (next === 'r') bytes.push(0x0d)
    else if (next === 't') bytes.push(0x09)
    else if (next === 'b') bytes.push(0x08)
    else if (next === 'f') bytes.push(0x0c)
    else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0))
    else if (next === '\r') {
      if (raw[i + 1] === '\n') i++
    } else if (next === '\n') {
      // 行续接符忽略
    } else if (next >= '0' && next <= '7') {
      let oct = next
      if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') {
        oct += raw[++i]!
        if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') {
          oct += raw[++i]!
        }
      }
      bytes.push(parseInt(oct, 8) & 0xff)
    } else {
      bytes.push(next.charCodeAt(0) & 0xff)
    }
  }
  return decodePdfBytes(Buffer.from(bytes))
}

function decodePdfHexString(hex: string): string {
  const cleaned = hex.replace(/\s+/g, '')
  if (!cleaned || !/^[0-9a-fA-F]+$/.test(cleaned)) return ''
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned
  return decodePdfBytes(Buffer.from(padded, 'hex'))
}

function decodePdfBytes(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // UTF-16BE with BOM
    const chars: string[] = []
    for (let i = 2; i + 1 < buf.length; i += 2) {
      chars.push(String.fromCharCode((buf[i]! << 8) | buf[i + 1]!))
    }
    return chars.join('')
  }
  // 过滤明显乱码控制符，保留可打印文本与常见空白
  let out = ''
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!
    if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e) || b >= 0xa0) {
      out += String.fromCharCode(b)
    }
  }
  return out
}

function extractTextFromPdfContentStream(content: string): string {
  const pieces: string[] = []
  let i = 0
  const len = content.length
  let inTextObject = false

  const readLiteral = (): string => {
    // content[i] === '('
    i++
    let depth = 1
    let buf = ''
    while (i < len && depth > 0) {
      const ch = content[i]!
      if (ch === '\\') {
        buf += ch
        i++
        if (i < len) buf += content[i]!
      } else if (ch === '(') {
        depth++
        buf += ch
      } else if (ch === ')') {
        depth--
        if (depth > 0) buf += ch
      } else {
        buf += ch
      }
      i++
    }
    return decodePdfLiteralString(buf)
  }

  const readHex = (): string => {
    // content[i] === '<' and content[i+1] !== '<'
    i++
    const start = i
    while (i < len && content[i] !== '>') i++
    const hex = content.slice(start, i)
    if (i < len && content[i] === '>') i++
    return decodePdfHexString(hex)
  }

  while (i < len) {
    const ch = content[i]!
    // 跳过空白与注释
    if (ch <= ' ') {
      i++
      continue
    }
    if (ch === '%') {
      while (i < len && content[i] !== '\n' && content[i] !== '\r') i++
      continue
    }
    if (!inTextObject) {
      if (
        ch === 'B' &&
        content[i + 1] === 'T' &&
        (i === 0 || !/[A-Za-z0-9_]/.test(content[i - 1]!)) &&
        (i + 2 >= len || !/[A-Za-z0-9_]/.test(content[i + 2]!))
      ) {
        inTextObject = true
        i += 2
        continue
      }
      i++
      continue
    }

    // 在 BT ... ET 块内
    if (
      ch === 'E' &&
      content[i + 1] === 'T' &&
      (i + 2 >= len || !/[A-Za-z0-9_]/.test(content[i + 2]!))
    ) {
      inTextObject = false
      pieces.push('\n')
      i += 2
      continue
    }

    if (ch === '(') {
      const txt = readLiteral()
      // 检查后续是否为 Tj / ' / "
      let j = i
      while (j < len && content[j]! <= ' ') j++
      const op2 = content.slice(j, j + 2)
      const op1 = content[j]
      if (op2 === 'Tj' || op1 === "'" || op1 === '"') {
        if (txt) pieces.push(txt)
        if (op1 === "'" || op1 === '"') pieces.push('\n')
        i = j + (op2 === 'Tj' ? 2 : 1)
      }
      continue
    }

    if (ch === '<' && content[i + 1] !== '<') {
      const txt = readHex()
      let j = i
      while (j < len && content[j]! <= ' ') j++
      if (content.slice(j, j + 2) === 'Tj') {
        if (txt) pieces.push(txt)
        i = j + 2
      }
      continue
    }

    if (ch === '[') {
      i++
      let arrText = ''
      while (i < len && content[i] !== ']') {
        const c = content[i]!
        if (c === '(') {
          arrText += readLiteral()
        } else if (c === '<' && content[i + 1] !== '<') {
          arrText += readHex()
        } else if (c === '-' || (c >= '0' && c <= '9') || c === '.') {
          const start = i
          while (i < len && /[-0-9.]/.test(content[i]!)) i++
          const num = Number(content.slice(start, i))
          if (Number.isFinite(num) && num < -120) {
            arrText += ' '
          }
        } else {
          i++
        }
      }
      if (i < len && content[i] === ']') i++
      let j = i
      while (j < len && content[j]! <= ' ') j++
      if (content.slice(j, j + 2) === 'TJ') {
        if (arrText) pieces.push(arrText)
        i = j + 2
      }
      continue
    }

    if (ch === 'T' && (content[i + 1] === '*' || content[i + 1] === 'd' || content[i + 1] === 'D')) {
      pieces.push('\n')
      i += 2
      continue
    }

    i++
  }

  return pieces
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function extractPdfTextPureJs(buf: Buffer): PdfExtractionResult {
  const latin = buf.toString('latin1')

  // 统计页数：优先 /Type /Page（非 /Pages），兼容 /Type /Pages 的 /Count
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g)
  let pageCount = pageMatches ? pageMatches.length : 0
  if (pageCount === 0) {
    const countRe = /\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g
    let m: RegExpExecArray | null
    while ((m = countRe.exec(latin)) !== null) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > pageCount) pageCount = n
    }
  }

  const hasComplexFonts = /\/(CIDFont|Type0|ToUnicode)\b/.test(latin)
  const extractedParts: string[] = []
  let searchPos = 0

  while (searchPos < latin.length) {
    const streamIdx = latin.indexOf('stream', searchPos)
    if (streamIdx < 0) break

    // 确认是独立关键字 stream 后接换行
    const before = streamIdx > 0 ? latin[streamIdx - 1]! : ' '
    let dataStart = streamIdx + 6
    if (/[A-Za-z0-9_]/.test(before)) {
      searchPos = dataStart
      continue
    }
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') {
      dataStart += 2
    } else if (latin[dataStart] === '\n') {
      dataStart += 1
    } else {
      searchPos = dataStart
      continue
    }

    const endIdx = latin.indexOf('endstream', dataStart)
    if (endIdx < 0) break
    searchPos = endIdx + 9

    const dictWindow = latin.slice(Math.max(0, streamIdx - 600), streamIdx)
    if (/\/Subtype\s*\/Image\b|\/(DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode)\b/.test(dictWindow)) {
      continue
    }

    let rawStream = buf.subarray(dataStart, endIdx)
    // 去掉紧邻 endstream 的尾随换行
    if (rawStream.length > 0 && rawStream[rawStream.length - 1] === 0x0a) {
      rawStream = rawStream.subarray(0, rawStream.length - 1)
    }
    if (rawStream.length > 0 && rawStream[rawStream.length - 1] === 0x0d) {
      rawStream = rawStream.subarray(0, rawStream.length - 1)
    }
    if (rawStream.length === 0) continue

    let decoded: Buffer | null = null
    if (/\/FlateDecode\b/.test(dictWindow)) {
      try {
        decoded = inflateSync(rawStream, { maxOutputLength: MAX_PDF_INFLATE_BYTES })
      } catch {
        try {
          decoded = inflateRawSync(rawStream, { maxOutputLength: MAX_PDF_INFLATE_BYTES })
        } catch {
          decoded = null
        }
      }
    } else if (!/\/Filter\b/.test(dictWindow)) {
      decoded = rawStream
    }

    if (!decoded || decoded.length === 0) continue
    const streamText = decoded.toString('latin1')
    if (!streamText.includes('BT')) continue

    const text = extractTextFromPdfContentStream(streamText)
    if (text) {
      extractedParts.push(text)
    }
  }

  return {
    text: extractedParts.join('\n\n').trim(),
    pageCount: pageCount > 0 ? pageCount : undefined,
    hasComplexFonts,
  }
}

async function extractPdfTextMacFallback(pdfPath: string): Promise<PdfExtractionResult | null> {
  if (process.platform !== 'darwin') return null

  // 1. 首选 macOS 原生 PDFKit（通过 osascript JXA，零外部依赖、完整支持中文/CIDFont）
  try {
    const { stdout } = await execFileAsync(
      'osascript',
      ['-l', 'JavaScript', '-e', JXA_PDF_SCRIPT, '--', pdfPath],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
    )
    const trimmed = stdout.trim()
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed) as { pageCount?: unknown; text?: unknown }
      const pageCount =
        typeof parsed.pageCount === 'number' && parsed.pageCount > 0 ? parsed.pageCount : undefined
      const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
      if (text || pageCount) {
        return { text, pageCount }
      }
    }
  } catch {
    // 继续尝试 python3 Quartz 兜底
  }

  // 2. 次选 python3 Quartz（若系统装有 PyObjC）
  try {
    const { stdout } = await execFileAsync('python3', ['-c', PY_PDF_SCRIPT, pdfPath], {
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
    })
    const trimmed = stdout.trim()
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed) as { pageCount?: unknown; text?: unknown }
      const pageCount =
        typeof parsed.pageCount === 'number' && parsed.pageCount > 0 ? parsed.pageCount : undefined
      const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
      if (text || pageCount) {
        return { text, pageCount }
      }
    }
  } catch {
    // 忽略兜底失败
  }

  return null
}

function buildPreviewUrl(threadId: string, fileName: string): string {
  return `${ATTACHMENT_PROTOCOL_SCHEME}://asset/${encodeURIComponent(threadId)}/${encodeURIComponent(fileName)}`
}

export class AttachmentService {
  readonly rootDir: string

  constructor(userDataDir: string) {
    this.rootDir = join(resolve(userDataDir), 'attachments')
  }

  private assertSafeThreadId(threadId: string): string {
    const trimmed = String(threadId ?? '').trim()
    if (!THREAD_ID_RE.test(trimmed)) {
      throw new Error('无效的会话标识')
    }
    return trimmed
  }

  private ensureThreadDir(safeThreadId: string): string {
    if (!existsSync(this.rootDir)) {
      mkdirSync(this.rootDir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(this.rootDir, 0o700)
      } catch {
        // 忽略非 POSIX 文件系统权限设置
      }
    }
    const dir = join(this.rootDir, safeThreadId)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(dir, 0o700)
      } catch {
        // 忽略非 POSIX 文件系统权限设置
      }
    }
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink() || !isWithinDir(this.rootDir, dir)) {
      throw new Error('附件存储目录校验失败')
    }
    return dir
  }

  resolveAttachmentPath(threadId: string, fileName: string): string | null {
    if (!THREAD_ID_RE.test(threadId)) return null
    if (
      !fileName ||
      fileName.includes('..') ||
      fileName.includes('/') ||
      fileName.includes('\\') ||
      basename(fileName) !== fileName ||
      !ATTACHMENT_FILENAME_RE.test(fileName)
    ) {
      return null
    }
    if (!existsSync(this.rootDir)) return null

    const threadDir = join(this.rootDir, threadId)
    if (!existsSync(threadDir)) return null
    try {
      const dirStat = lstatSync(threadDir)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null
      if (!isWithinDir(this.rootDir, threadDir)) return null

      const targetPath = join(threadDir, fileName)
      if (!existsSync(targetPath)) return null
      const fileStat = lstatSync(targetPath)
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) return null
      if (!isWithinDir(threadDir, targetPath)) return null
      if (!isWithinDir(this.rootDir, targetPath)) return null
      return realpathSync(targetPath)
    } catch {
      return null
    }
  }

  cleanupThread(threadId: string): void {
    if (!THREAD_ID_RE.test(threadId)) return
    const threadDir = join(this.rootDir, threadId)
    if (!existsSync(threadDir)) return
    try {
      const st = lstatSync(threadDir)
      if (st.isDirectory() && !st.isSymbolicLink() && isWithinDir(this.rootDir, threadDir)) {
        rmSync(threadDir, { recursive: true, force: true })
      }
    } catch {
      // 忽略清理异常
    }
  }

  async pickAttachments(threadId: string, mainWindow?: BrowserWindow): Promise<AttachmentRef[]> {
    const safeThreadId = this.assertSafeThreadId(threadId)
    const options: Electron.OpenDialogOptions = {
      title: '选择附件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '图片、PDF 与文本代码',
          extensions: [
            'png',
            'jpg',
            'jpeg',
            'webp',
            'gif',
            'pdf',
            'txt',
            'md',
            'markdown',
            'json',
            'jsonl',
            'csv',
            'yaml',
            'yml',
            'xml',
            'html',
            'toml',
            'env',
            'log',
            'ts',
            'tsx',
            'js',
            'jsx',
            'py',
            'go',
            'rs',
            'java',
            'swift',
            'c',
            'cpp',
            'h',
            'css',
            'scss',
            'sql',
            'sh',
          ],
        },
        { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
        { name: 'PDF 文档', extensions: ['pdf'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    }

    const picked = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options)

    if (picked.canceled || picked.filePaths.length === 0) {
      return []
    }
    return this.ingestPaths(safeThreadId, picked.filePaths)
  }

  async ingestPaths(threadId: string, paths: string[]): Promise<AttachmentRef[]> {
    const safeThreadId = this.assertSafeThreadId(threadId)
    const uniquePaths: string[] = []
    const seen = new Set<string>()
    for (const raw of paths) {
      const trimmed = String(raw ?? '').trim()
      if (!trimmed) continue
      const resolved = resolve(trimmed)
      if (seen.has(resolved)) continue
      seen.add(resolved)
      uniquePaths.push(resolved)
    }
    if (uniquePaths.length === 0) return []
    if (uniquePaths.length > MAX_BATCH_FILES) {
      throw new Error(`单次最多添加 ${MAX_BATCH_FILES} 个附件`)
    }

    const results: AttachmentRef[] = []
    for (const filePath of uniquePaths) {
      if (!existsSync(filePath)) {
        throw new Error(`文件不存在：${basename(filePath)}`)
      }
      const st = statSync(filePath)
      if (!st.isFile()) {
        throw new Error(`不支持直接添加文件夹：${basename(filePath)}`)
      }
      if (st.size <= 0) {
        throw new Error(`文件为空：${basename(filePath)}`)
      }
      if (st.size > MAX_IMAGE_INPUT_BYTES) {
        throw new Error(`文件「${basename(filePath)}」超过 20MB 上限`)
      }
      const bytes = readFileSync(filePath)
      const ref = await this.ingestBuffer(safeThreadId, {
        name: basename(filePath),
        mimeType: '',
        bytes,
      })
      results.push(ref)
    }
    return results
  }

  async ingestBuffer(threadId: string, input: IngestBufferInput): Promise<AttachmentRef> {
    const safeThreadId = this.assertSafeThreadId(threadId)
    const buf = toBuffer(input.bytes)
    if (buf.length === 0) {
      throw new Error('附件内容为空')
    }

    const rawName = String(input.name ?? '').trim()
    const rawExt = extname(rawName).toLowerCase()
    const rawMime = String(input.mimeType ?? '').trim().toLowerCase()

    // 1. 严格按真实魔数优先识别图片
    const imgFmt = detectImageFormat(buf)
    if (imgFmt) {
      return this.ingestImage(safeThreadId, buf, imgFmt, rawName)
    }

    // 2. 按真实魔数识别 PDF
    if (isPdfMagic(buf)) {
      return this.ingestPdf(safeThreadId, buf, rawName)
    }

    // 3. 拦截伪造扩展名或损坏的图片 / PDF
    if (
      IMAGE_EXTENSIONS.has(rawExt) ||
      (rawMime.startsWith('image/') && rawMime !== 'image/svg+xml')
    ) {
      throw new Error('图片文件格式无效或已损坏，仅支持 PNG、JPG、WebP、GIF')
    }
    if (rawExt === '.pdf' || rawMime === 'application/pdf') {
      throw new Error('PDF 文件格式无效或已损坏')
    }

    // 4. 拦截已知二进制/归档/音视频格式
    if (KNOWN_BINARY_EXTENSIONS.has(rawExt)) {
      throw new Error(`暂不支持 ${rawExt} 二进制文件，请转为图片、PDF 或纯文本`)
    }

    // 5. 文本 / 代码 / 配置 / 日志文件
    return this.ingestText(safeThreadId, buf, rawName, rawMime)
  }

  private async ingestImage(
    safeThreadId: string,
    inputBuf: Buffer,
    fmt: ImageFormatInfo,
    rawName: string,
  ): Promise<AttachmentRef> {
    if (inputBuf.length > MAX_IMAGE_INPUT_BYTES) {
      throw new Error('图片大小不能超过 20MB')
    }

    const displayName = sanitizeDisplayName(rawName, fmt.ext)
    let finalBuf = inputBuf
    let finalMime = fmt.mimeType
    let finalExt = fmt.ext

    const probed = probeImageDimensions(inputBuf, fmt.kind)
    let width = probed?.width
    let height = probed?.height

    let img: Electron.NativeImage | null = null
    try {
      const candidate = nativeImage?.createFromBuffer?.(inputBuf)
      if (candidate && !candidate.isEmpty()) {
        img = candidate
      }
    } catch {
      img = null
    }

    // 若 nativeImage 暂未直接解码 WebP/GIF 且需要缩放或压缩，在 macOS 用内置 sips 转临时 PNG
    const needsResizeByProbe =
      width !== undefined && height !== undefined && Math.max(width, height) > MAX_IMAGE_EDGE_PX
    const needsCompressBySize =
      inputBuf.length > MAX_IMAGE_FINAL_BYTES ||
      (fmt.kind === 'png' && inputBuf.length > MAX_IMAGE_PNG_BYTES)

    if (
      !img &&
      process.platform === 'darwin' &&
      (fmt.kind === 'webp' || fmt.kind === 'gif') &&
      (needsResizeByProbe || needsCompressBySize)
    ) {
      const tmpDir = mkdtempSync(join(tmpdir(), 'yituo-att-img-'))
      const srcTmp = join(tmpDir, `src${fmt.ext}`)
      const outTmp = join(tmpDir, 'converted.png')
      try {
        writeFileSync(srcTmp, inputBuf, { mode: 0o600 })
        await execFileAsync('sips', ['-s', 'format', 'png', srcTmp, '--out', outTmp], {
          timeout: 5000,
          maxBuffer: 1024 * 1024,
        })
        const converted = nativeImage?.createFromPath?.(outTmp)
        if (converted && !converted.isEmpty()) {
          img = converted
        }
      } catch {
        // 回落原始图片
      } finally {
        rmSync(tmpDir, { recursive: true, force: true })
      }
    }

    if (img && !img.isEmpty()) {
      const size = img.getSize()
      if (size.width > 0 && size.height > 0) {
        width = size.width
        height = size.height
        let working = img

        if (Math.max(width, height) > MAX_IMAGE_EDGE_PX) {
          const scale = MAX_IMAGE_EDGE_PX / Math.max(width, height)
          const targetW = Math.max(1, Math.round(width * scale))
          const targetH = Math.max(1, Math.round(height * scale))
          working = img.resize({ width: targetW, height: targetH, quality: 'best' })
          width = targetW
          height = targetH

          if (fmt.kind === 'jpeg') {
            finalBuf = working.toJPEG(88)
            finalMime = 'image/jpeg'
            finalExt = '.jpg'
          } else {
            const pngBuf = working.toPNG()
            if (pngBuf.length > MAX_IMAGE_PNG_BYTES) {
              finalBuf = working.toJPEG(88)
              finalMime = 'image/jpeg'
              finalExt = '.jpg'
            } else {
              finalBuf = pngBuf
              finalMime = 'image/png'
              finalExt = '.png'
            }
          }
        } else if (fmt.kind === 'png' && inputBuf.length > MAX_IMAGE_PNG_BYTES) {
          const jpgBuf = working.toJPEG(88)
          if (jpgBuf.length > 0 && jpgBuf.length < inputBuf.length) {
            finalBuf = jpgBuf
            finalMime = 'image/jpeg'
            finalExt = '.jpg'
          }
        } else if (inputBuf.length > MAX_IMAGE_FINAL_BYTES) {
          const jpgBuf = working.toJPEG(85)
          if (jpgBuf.length > 0) {
            finalBuf = jpgBuf
            finalMime = 'image/jpeg'
            finalExt = '.jpg'
          }
        }

        // 双重保险：若仍大于 4.8MB，进一步降质压缩防止撞 Claude/Codex 5MB 上限
        if (finalBuf.length > MAX_IMAGE_FINAL_BYTES) {
          const smaller = working.toJPEG(75)
          if (smaller.length > 0 && smaller.length < finalBuf.length) {
            finalBuf = smaller
            finalMime = 'image/jpeg'
            finalExt = '.jpg'
          }
        }
      }
    }

    if (finalBuf.length > 5 * 1024 * 1024) {
      throw new Error('图片压缩后仍超过 5MB 上限，请降低分辨率后重试')
    }

    const threadDir = this.ensureThreadDir(safeThreadId)
    const sha16 = sha256Hex16(finalBuf)
    const fileName = `${sha16}${finalExt}`
    const diskPath = join(threadDir, fileName)
    if (!existsSync(diskPath)) {
      writeFileSync(diskPath, finalBuf, { mode: 0o600 })
    }

    return {
      id: `att_${sha16.slice(0, 8)}_${randomUUID().slice(0, 6)}`,
      kind: 'image',
      name: displayName,
      mimeType: finalMime,
      sizeBytes: finalBuf.length,
      diskPath,
      previewUrl: buildPreviewUrl(safeThreadId, fileName),
      width,
      height,
      estimatedTokens: estimateImageTokens(width, height),
    }
  }

  private ingestText(
    safeThreadId: string,
    buf: Buffer,
    rawName: string,
    rawMime: string,
  ): AttachmentRef {
    if (buf.length > MAX_TEXT_BYTES) {
      throw new Error('文本文件大小不能超过 10MB')
    }

    const text = assertValidTextBuffer(buf)
    const displayName = sanitizeDisplayName(rawName, '.txt')
    const storageExt = sanitizeStorageExt(displayName, '.txt')
    const mimeType = TEXT_MIME_BY_EXT[storageExt] || (rawMime.startsWith('text/') ? rawMime : 'text/plain')
    const lineCount = text.length === 0 ? 0 : text.split(/\r?\n/).length

    const threadDir = this.ensureThreadDir(safeThreadId)
    const sha16 = sha256Hex16(buf)
    const fileName = `${sha16}${storageExt}`
    const diskPath = join(threadDir, fileName)
    if (!existsSync(diskPath)) {
      writeFileSync(diskPath, buf, { mode: 0o600 })
    }

    let inlineText: string
    if (Buffer.byteLength(text, 'utf8') <= INLINE_TEXT_LIMIT_BYTES && text.length <= INLINE_TEXT_LIMIT_BYTES) {
      inlineText = text
    } else {
      const preview = truncateUtf8(text, PREVIEW_TEXT_LIMIT_BYTES)
      inlineText = `${preview}\n\n...[已截断，完整文件共 ${lineCount} 行 / ${formatBytes(buf.length)}，请使用 read 工具按需分段读取：${diskPath}]`
    }

    return {
      id: `att_${sha16.slice(0, 8)}_${randomUUID().slice(0, 6)}`,
      kind: 'text',
      name: displayName,
      mimeType,
      sizeBytes: buf.length,
      diskPath,
      inlineText,
      lineCount,
      estimatedTokens: Math.max(32, estimateTextTokens(inlineText) + 24),
    }
  }

  private async ingestPdf(
    safeThreadId: string,
    buf: Buffer,
    rawName: string,
  ): Promise<AttachmentRef> {
    if (buf.length > MAX_PDF_BYTES) {
      throw new Error('PDF 文件大小不能超过 20MB')
    }

    const displayName = sanitizeDisplayName(rawName, '.pdf')
    const threadDir = this.ensureThreadDir(safeThreadId)
    const sha16 = sha256Hex16(buf)
    const fileName = `${sha16}.pdf`
    const diskPath = join(threadDir, fileName)
    if (!existsSync(diskPath)) {
      writeFileSync(diskPath, buf, { mode: 0o600 })
    }

    // 分层提取：先纯 JS 轻量解析；macOS 上若为空或含复杂 CID/ToUnicode 字体则用系统 PDFKit / Quartz 兜底
    const jsRes = extractPdfTextPureJs(buf)
    let extractedText = jsRes.text
    let pageCount = jsRes.pageCount

    if (
      process.platform === 'darwin' &&
      (!extractedText || extractedText.length < 24 || jsRes.hasComplexFonts)
    ) {
      const macRes = await extractPdfTextMacFallback(diskPath)
      if (macRes) {
        if (macRes.pageCount && macRes.pageCount > 0) {
          pageCount = macRes.pageCount
        }
        if (macRes.text && macRes.text.length >= extractedText.length) {
          extractedText = macRes.text
        }
      }
    }

    extractedText = extractedText.replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim()

    let extractedPath: string | undefined
    let lineCount: number | undefined
    let inlineText: string
    let estimatedTokens: number

    if (extractedText.length > 0) {
      const extractedFile = `${sha16}.extracted.txt`
      extractedPath = join(threadDir, extractedFile)
      if (!existsSync(extractedPath)) {
        writeFileSync(extractedPath, `${extractedText}\n`, { encoding: 'utf8', mode: 0o600 })
      }
      lineCount = extractedText.split('\n').length

      if (
        Buffer.byteLength(extractedText, 'utf8') <= INLINE_TEXT_LIMIT_BYTES &&
        extractedText.length <= INLINE_TEXT_LIMIT_BYTES
      ) {
        inlineText = extractedText
      } else {
        const preview = truncateUtf8(extractedText, PREVIEW_TEXT_LIMIT_BYTES)
        const pageInfo = pageCount ? ` / ${pageCount} 页` : ''
        inlineText = `${preview}\n\n...[已截断，完整 PDF 提取文本共 ${lineCount} 行${pageInfo}，请使用 read 工具按需分段读取：${extractedPath}]`
      }
      estimatedTokens = Math.max(64, estimateTextTokens(inlineText) + 32)
    } else {
      inlineText = pageCount ? `扫描版 PDF（共 ${pageCount} 页），无可选文本` : '扫描版 PDF，无可选文本'
      estimatedTokens = 64
    }

    return {
      id: `att_${sha16.slice(0, 8)}_${randomUUID().slice(0, 6)}`,
      kind: 'pdf',
      name: displayName,
      mimeType: 'application/pdf',
      sizeBytes: buf.length,
      diskPath,
      inlineText,
      extractedPath,
      lineCount,
      pageCount,
      estimatedTokens,
    }
  }
}
