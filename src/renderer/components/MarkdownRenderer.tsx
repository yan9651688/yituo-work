/**
 * 零依赖纯 React AST Markdown 渲染器（Codex / Antigravity 原生级质感）：
 * - 全程纯 React 节点渲染，严禁 dangerouslySetInnerHTML，彻底防 XSS
 * - 流式未闭合围栏代码块容错：实时渲染为生长中的代码块卡片，绝不闪现裸露反引号
 * - 内置轻量多语言语法高亮（bash/ts/js/json/python/go/css/html/sql/diff/yaml）
 * - React.memo + useMemo 缓存，保证长对话滚动与流式输出 60fps 丝滑
 */

import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { IconCheck } from './Icons'

export interface MarkdownRendererProps {
  content: string
  streaming?: boolean
  compact?: boolean
  className?: string
}

type Align = 'left' | 'center' | 'right' | null

interface ListItemNode {
  text: string
  children: BlockNode[]
}

type BlockNode =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'code'; lang: string; code: string; unclosed?: boolean }
  | { type: 'blockquote'; blocks: BlockNode[] }
  | { type: 'list'; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: 'table'; headers: string[]; alignments: Align[]; rows: string[][] }
  | { type: 'hr' }
  | { type: 'paragraph'; text: string }

interface HighlightToken {
  text: string
  cls?: string
}

const FENCE_OPEN_RE = /^([ \t]{0,3})(`{3,}|~{3,})[ \t]*([^\s`~]*)[^\n]*$/
const HEADING_RE = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/
const HR_RE = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const BLOCKQUOTE_RE = /^[ \t]{0,3}> ?(.*)$/
const UL_ITEM_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/
const OL_ITEM_RE = /^([ \t]*)(\d{1,9})[.)][ \t]+(.*)$/
const TABLE_SEP_RE = /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/
const TABLE_SEP_SINGLE_RE = /^[ \t]*\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/

function measureIndent(raw: string): number {
  let count = 0
  for (let i = 0; i < raw.length; i++) {
    count += raw.charAt(i) === '\t' ? 2 : 1
  }
  return count
}

function leadingIndent(line: string): number {
  const m = /^[ \t]*/.exec(line)
  return m ? measureIndent(m[0]) : 0
}

function stripIndent(line: string, maxCols: number): string {
  let cols = 0
  let idx = 0
  while (idx < line.length && cols < maxCols) {
    const ch = line.charAt(idx)
    if (ch === ' ') {
      cols += 1
      idx += 1
    } else if (ch === '\t') {
      cols += 2
      idx += 1
    } else {
      break
    }
  }
  return line.slice(idx)
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)

  const cells: string[] = []
  let current = ''
  let inCode = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charAt(i)
    if (ch === '\\' && i + 1 < trimmed.length && trimmed.charAt(i + 1) === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '`') {
      inCode = !inCode
      current += ch
      continue
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function isTableSeparator(line: string): boolean {
  return TABLE_SEP_RE.test(line) || TABLE_SEP_SINGLE_RE.test(line)
}

function parseTableAlignments(line: string): Align[] {
  return splitTableRow(line).map((cell) => {
    const t = cell.trim()
    const left = t.startsWith(':')
    const right = t.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx]
  if (line === undefined) return true
  if (line.trim() === '') return true
  if (FENCE_OPEN_RE.test(line)) return true
  if (HEADING_RE.test(line)) return true
  if (HR_RE.test(line)) return true
  if (BLOCKQUOTE_RE.test(line)) return true
  if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) return true
  const nextLine = lines[idx + 1]
  if (nextLine !== undefined && line.includes('|') && isTableSeparator(nextLine)) return true
  return false
}

function parseBlocks(markdown: string, depth = 0): BlockNode[] {
  if (!markdown) return []
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const blocks: BlockNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''

    // 空行跳过
    if (line.trim() === '') {
      i += 1
      continue
    }

    // 1. 围栏代码块（支持流式未闭合实时渲染）
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const fenceSeq = fenceMatch[2] ?? '```'
      const fenceChar = fenceSeq.charAt(0)
      const fenceLen = fenceSeq.length
      const lang = (fenceMatch[3] ?? '').toLowerCase()
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)

      const codeLines: string[] = []
      let closed = false
      i += 1
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        if (closeRe.test(cur)) {
          closed = true
          i += 1
          break
        }
        codeLines.push(cur)
        i += 1
      }
      blocks.push({
        type: 'code',
        lang,
        code: codeLines.join('\n'),
        unclosed: !closed,
      })
      continue
    }

    // 2. 水平分割线（需在列表之前判断，避免 `- - -` / `* * *` 被误判为列表）
    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // 3. 标题（# – ######，视觉收敛至 4 级）
    const headingMatch = HEADING_RE.exec(line)
    if (headingMatch) {
      const hashes = headingMatch[1] ?? '#'
      const headingText = (headingMatch[2] ?? '').trim()
      const rawLevel = hashes.length
      const level = (rawLevel > 4 ? 4 : rawLevel) as 1 | 2 | 3 | 4
      blocks.push({ type: 'heading', level, text: headingText })
      i += 1
      continue
    }

    // 4. 引用块
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const qm = BLOCKQUOTE_RE.exec(lines[i] ?? '')
        if (qm) {
          quoteLines.push(qm[1] ?? '')
          i += 1
        } else {
          break
        }
      }
      const inner =
        depth < 6
          ? parseBlocks(quoteLines.join('\n'), depth + 1)
          : [{ type: 'paragraph' as const, text: quoteLines.join('\n') }]
      blocks.push({ type: 'blockquote', blocks: inner })
      continue
    }

    // 5. GFM 表格
    const sepLine = lines[i + 1]
    if (sepLine !== undefined && line.includes('|') && isTableSeparator(sepLine)) {
      const headers = splitTableRow(line)
      const alignments = parseTableAlignments(sepLine)
      const rows: string[][] = []
      i += 2
      while (i < lines.length) {
        const rowLine = lines[i] ?? ''
        if (rowLine.trim() === '' || !rowLine.includes('|')) break
        if (
          FENCE_OPEN_RE.test(rowLine) ||
          HEADING_RE.test(rowLine) ||
          HR_RE.test(rowLine) ||
          BLOCKQUOTE_RE.test(rowLine)
        ) {
          break
        }
        const cells = splitTableRow(rowLine)
        while (cells.length < headers.length) cells.push('')
        rows.push(cells.slice(0, headers.length))
        i += 1
      }
      blocks.push({ type: 'table', headers, alignments, rows })
      continue
    }

    // 6. 有序 / 无序列表（支持缩进嵌套与子代码块）
    const ulFirst = UL_ITEM_RE.exec(line)
    const olFirst = ulFirst ? null : OL_ITEM_RE.exec(line)
    const listFirst = ulFirst ?? olFirst
    if (listFirst) {
      const ordered = Boolean(olFirst)
      const baseIndent = measureIndent(listFirst[1] ?? '')
      const start = olFirst ? Math.max(1, Number.parseInt(olFirst[2] ?? '1', 10) || 1) : 1
      const items: ListItemNode[] = []

      while (i < lines.length) {
        const curLine = lines[i] ?? ''
        const m = ordered ? OL_ITEM_RE.exec(curLine) : UL_ITEM_RE.exec(curLine)
        if (!m) break
        const indent = measureIndent(m[1] ?? '')
        if (indent !== baseIndent) break

        const textParts: string[] = [m[3] ?? '']
        const childLines: string[] = []
        let inChildFence = false
        let childFenceCloseRe: RegExp | null = null
        i += 1

        while (i < lines.length) {
          const nextLine = lines[i] ?? ''

          if (inChildFence) {
            const dedented = stripIndent(nextLine, baseIndent + 2)
            childLines.push(dedented)
            if (childFenceCloseRe?.test(dedented)) {
              inChildFence = false
              childFenceCloseRe = null
            }
            i += 1
            continue
          }

          if (nextLine.trim() === '') {
            let look = i + 1
            while (look < lines.length && (lines[look] ?? '').trim() === '') look += 1
            if (look >= lines.length) break
            const nextNonEmpty = lines[look] ?? ''
            const nextIndent = leadingIndent(nextNonEmpty)
            if (nextIndent > baseIndent) {
              childLines.push('')
              i += 1
              continue
            }
            const siblingMatch = ordered ? OL_ITEM_RE.exec(nextNonEmpty) : UL_ITEM_RE.exec(nextNonEmpty)
            if (siblingMatch && measureIndent(siblingMatch[1] ?? '') === baseIndent) {
              i = look
            }
            break
          }

          const nextIndent = leadingIndent(nextLine)
          if (nextIndent > baseIndent) {
            const dedented = stripIndent(nextLine, Math.min(nextIndent, baseIndent + 2))
            const subFence = FENCE_OPEN_RE.exec(dedented)
            if (subFence) {
              const subSeq = subFence[2] ?? '```'
              inChildFence = true
              childFenceCloseRe = new RegExp(`^[ \\t]{0,3}${subSeq.charAt(0)}{${subSeq.length},}[ \\t]*$`)
              childLines.push(dedented)
              i += 1
              continue
            }
            if (
              childLines.length > 0 ||
              UL_ITEM_RE.test(dedented) ||
              OL_ITEM_RE.test(dedented) ||
              BLOCKQUOTE_RE.test(dedented)
            ) {
              childLines.push(dedented)
            } else {
              textParts.push(dedented.trim())
            }
            i += 1
            continue
          }

          break
        }

        const children =
          childLines.length > 0 && depth < 6 ? parseBlocks(childLines.join('\n'), depth + 1) : []
        items.push({
          text: textParts.join('\n'),
          children,
        })
      }

      blocks.push({ type: 'list', ordered, start, items })
      continue
    }

    // 7. 段落
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i] ?? '')
      i += 1
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') })
  }

  return blocks
}

function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href
    }
  } catch {
    return null
  }
  return null
}

function isWordChar(ch: string): boolean {
  return ch.length > 0 && /[A-Za-z0-9_]/.test(ch)
}

function isSpaceChar(ch: string): boolean {
  return ch.length > 0 && /\s/.test(ch)
}

function findMatchingBracket(str: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < str.length; i++) {
    const ch = str.charAt(i)
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '`') {
      const endTick = str.indexOf('`', i + 1)
      if (endTick !== -1) i = endTick
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function findMatchingParen(str: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < str.length; i++) {
    const ch = str.charAt(i)
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    } else if (isSpaceChar(ch)) {
      return -1
    }
  }
  return -1
}

function parseInlineLine(text: string, depth = 0): ReactNode[] {
  if (!text) return []
  if (depth > 8) return [text]

  const out: ReactNode[] = []
  let buf = ''
  let i = 0
  let keyIdx = 0

  const flush = () => {
    if (buf) {
      out.push(buf)
      buf = ''
    }
  }

  while (i < text.length) {
    const ch = text.charAt(i)

    // 反斜杠转义标点
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|]/.test(text.charAt(i + 1))) {
      buf += text.charAt(i + 1)
      i += 2
      continue
    }

    // 行内代码 `code` 或 ``code``
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < text.length && text.charAt(i + ticks) === '`') ticks += 1
      const delim = '`'.repeat(ticks)
      const closeIdx = text.indexOf(delim, i + ticks)
      if (closeIdx !== -1) {
        let code = text.slice(i + ticks, closeIdx)
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1)
        }
        flush()
        out.push(
          <code key={`c-${keyIdx++}`} className="yw-md-inline-code">
            {code}
          </code>,
        )
        i = closeIdx + ticks
        continue
      }
    }

    // 链接 [label](url)（仅放行 http/https，彻底杜绝 javascript: 等协议）
    if (ch === '[') {
      const closeBracket = findMatchingBracket(text, i)
      if (closeBracket !== -1 && text.charAt(closeBracket + 1) === '(') {
        const closeParen = findMatchingParen(text, closeBracket + 1)
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket)
          const rawUrl = text.slice(closeBracket + 2, closeParen)
          const safeHref = sanitizeHref(rawUrl)
          flush()
          if (safeHref) {
            out.push(
              <a
                key={`a-${keyIdx++}`}
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="yw-md-link"
              >
                {parseInlineLine(label, depth + 1)}
              </a>,
            )
          } else {
            out.push(<Fragment key={`u-${keyIdx++}`}>{parseInlineLine(label, depth + 1)}</Fragment>)
          }
          i = closeParen + 1
          continue
        }
      }
    }

    // 粗斜体 ***text***
    if (ch === '*' && text.startsWith('***', i) && i + 3 < text.length && !isSpaceChar(text.charAt(i + 3))) {
      const closeIdx = text.indexOf('***', i + 3)
      if (closeIdx !== -1 && closeIdx > i + 3 && !isSpaceChar(text.charAt(closeIdx - 1))) {
        flush()
        out.push(
          <strong key={`bi-${keyIdx++}`}>
            <em>{parseInlineLine(text.slice(i + 3, closeIdx), depth + 1)}</em>
          </strong>,
        )
        i = closeIdx + 3
        continue
      }
    }

    // 粗体 **text**
    if (ch === '*' && text.charAt(i + 1) === '*' && i + 2 < text.length && !isSpaceChar(text.charAt(i + 2))) {
      const closeIdx = text.indexOf('**', i + 2)
      if (closeIdx !== -1 && closeIdx > i + 2 && !isSpaceChar(text.charAt(closeIdx - 1))) {
        flush()
        out.push(
          <strong key={`b-${keyIdx++}`}>
            {parseInlineLine(text.slice(i + 2, closeIdx), depth + 1)}
          </strong>,
        )
        i = closeIdx + 2
        continue
      }
    }

    // 粗体 __text__（避开标识符内部下划线）
    if (
      ch === '_' &&
      text.charAt(i + 1) === '_' &&
      !isWordChar(text.charAt(i - 1)) &&
      i + 2 < text.length &&
      !isSpaceChar(text.charAt(i + 2))
    ) {
      const closeIdx = text.indexOf('__', i + 2)
      if (
        closeIdx !== -1 &&
        closeIdx > i + 2 &&
        !isSpaceChar(text.charAt(closeIdx - 1)) &&
        !isWordChar(text.charAt(closeIdx + 2))
      ) {
        flush()
        out.push(
          <strong key={`bu-${keyIdx++}`}>
            {parseInlineLine(text.slice(i + 2, closeIdx), depth + 1)}
          </strong>,
        )
        i = closeIdx + 2
        continue
      }
    }

    // 删除线 ~~text~~
    if (ch === '~' && text.charAt(i + 1) === '~' && i + 2 < text.length && !isSpaceChar(text.charAt(i + 2))) {
      const closeIdx = text.indexOf('~~', i + 2)
      if (closeIdx !== -1 && closeIdx > i + 2 && !isSpaceChar(text.charAt(closeIdx - 1))) {
        flush()
        out.push(
          <del key={`d-${keyIdx++}`}>
            {parseInlineLine(text.slice(i + 2, closeIdx), depth + 1)}
          </del>,
        )
        i = closeIdx + 2
        continue
      }
    }

    // 斜体 *text*
    if (ch === '*' && text.charAt(i + 1) !== '*' && i + 1 < text.length && !isSpaceChar(text.charAt(i + 1))) {
      let closeIdx = -1
      for (let j = i + 1; j < text.length; j++) {
        if (text.charAt(j) === '\\') {
          j += 1
          continue
        }
        if (text.charAt(j) === '*' && text.charAt(j + 1) !== '*' && text.charAt(j - 1) !== '*') {
          if (!isSpaceChar(text.charAt(j - 1))) {
            closeIdx = j
            break
          }
        }
      }
      if (closeIdx !== -1) {
        flush()
        out.push(
          <em key={`i-${keyIdx++}`}>
            {parseInlineLine(text.slice(i + 1, closeIdx), depth + 1)}
          </em>,
        )
        i = closeIdx + 1
        continue
      }
    }

    // 斜体 _text_（仅单词边界，避免 snake_case 误触发）
    if (
      ch === '_' &&
      text.charAt(i + 1) !== '_' &&
      !isWordChar(text.charAt(i - 1)) &&
      i + 1 < text.length &&
      !isSpaceChar(text.charAt(i + 1))
    ) {
      let closeIdx = -1
      for (let j = i + 1; j < text.length; j++) {
        if (text.charAt(j) === '\\') {
          j += 1
          continue
        }
        if (
          text.charAt(j) === '_' &&
          text.charAt(j + 1) !== '_' &&
          !isSpaceChar(text.charAt(j - 1)) &&
          !isWordChar(text.charAt(j + 1))
        ) {
          closeIdx = j
          break
        }
      }
      if (closeIdx !== -1) {
        flush()
        out.push(
          <em key={`iu-${keyIdx++}`}>
            {parseInlineLine(text.slice(i + 1, closeIdx), depth + 1)}
          </em>,
        )
        i = closeIdx + 1
        continue
      }
    }

    // 裸链接 https://... / http://...
    if (
      ch === 'h' &&
      (text.startsWith('https://', i) || text.startsWith('http://', i)) &&
      (i === 0 || /[\s([（【「『:：,，;；]/.test(text.charAt(i - 1)))
    ) {
      const m = /^https?:\/\/[^\s<>()[\]'"，。！？；：）】」』]+/.exec(text.slice(i))
      if (m) {
        let rawUrl = m[0]
        while (rawUrl.length > 0 && /[.,;:!?]$/.test(rawUrl)) {
          rawUrl = rawUrl.slice(0, -1)
        }
        const safeHref = sanitizeHref(rawUrl)
        if (safeHref) {
          flush()
          out.push(
            <a
              key={`al-${keyIdx++}`}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              className="yw-md-link"
            >
              {rawUrl}
            </a>,
          )
          i += rawUrl.length
          continue
        }
      }
    }

    buf += ch
    i += 1
  }

  flush()
  return out
}

function renderInline(text: string): ReactNode {
  if (!text.includes('\n')) return parseInlineLine(text)
  const lines = text.split('\n')
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {idx > 0 && <br />}
      {parseInlineLine(line)}
    </Fragment>
  ))
}

/* ===========================
 * 轻量多语言语法高亮器（纯 React token）
 * =========================== */

const MAX_HIGHLIGHT_CHARS = 40_000

const TS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'for', 'from', 'function', 'get', 'if', 'implements', 'import', 'in', 'instanceof',
  'interface', 'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public',
  'readonly', 'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true',
  'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
  'as', 'keyof', 'infer', 'satisfies', 'declare', 'namespace', 'abstract', 'override',
])

const TS_TYPES = new Set([
  'string', 'number', 'boolean', 'any', 'unknown', 'never', 'object', 'symbol', 'bigint',
  'Record', 'Partial', 'Required', 'Pick', 'Omit', 'Promise', 'Array', 'Map', 'Set',
  'Date', 'Error', 'RegExp', 'ReactNode', 'JSX',
])

const PY_KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
  'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
  'True', 'try', 'while', 'with', 'yield', 'match', 'case', 'self',
])

const GO_KEYWORDS = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough',
  'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range',
  'return', 'select', 'struct', 'switch', 'type', 'var', 'true', 'false', 'nil', 'iota',
])

const GO_TYPES = new Set([
  'string', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32',
  'uint64', 'uintptr', 'float32', 'float64', 'bool', 'byte', 'rune', 'error', 'any',
])

const SH_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac',
  'in', 'function', 'return', 'export', 'local', 'readonly', 'unset', 'set', 'shift',
  'exit', 'break', 'continue', 'source', 'true', 'false',
])

const SH_COMMANDS = new Set([
  'cd', 'ls', 'pwd', 'cat', 'echo', 'printf', 'grep', 'rg', 'sed', 'awk', 'find', 'xargs',
  'cp', 'mv', 'rm', 'mkdir', 'touch', 'chmod', 'chown', 'ln', 'curl', 'wget', 'git',
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'node', 'python', 'python3', 'pip',
  'docker', 'kubectl', 'sudo', 'brew', 'tar', 'zip', 'unzip', 'ssh', 'scp', 'ps',
  'kill', 'tail', 'head', 'wc', 'sort', 'uniq', 'jq', 'make', 'go', 'cargo', 'open',
])

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS',
  'ON', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'TRUE', 'FALSE', 'ORDER', 'BY',
  'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
  'DELETE', 'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW', 'DATABASE', 'PRIMARY',
  'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE', 'DEFAULT', 'CHECK', 'CASE', 'WHEN', 'THEN',
  'ELSE', 'END', 'DISTINCT', 'UNION', 'ALL', 'EXISTS', 'BETWEEN', 'LIKE', 'ILIKE',
  'DESC', 'ASC', 'WITH', 'RETURNING', 'BEGIN', 'COMMIT', 'ROLLBACK', 'IF',
])

const SQL_FUNCS = new Set([
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'NOW', 'CAST', 'CONCAT', 'LOWER',
  'UPPER', 'SUBSTRING', 'LENGTH', 'TRIM', 'ROUND', 'DATE', 'JSON_EXTRACT',
])

function normalizeLang(lang: string): string {
  const l = lang.trim().toLowerCase()
  if (l === 'typescript' || l === 'tsx' || l === 'mts' || l === 'cts') return 'ts'
  if (l === 'javascript' || l === 'jsx' || l === 'mjs' || l === 'cjs') return 'js'
  if (l === 'sh' || l === 'zsh' || l === 'shell' || l === 'shellscript' || l === 'console') return 'bash'
  if (l === 'py') return 'python'
  if (l === 'golang') return 'go'
  if (l === 'jsonc' || l === 'json5') return 'json'
  if (l === 'scss' || l === 'less') return 'css'
  if (l === 'xml' || l === 'svg' || l === 'xhtml') return 'html'
  if (l === 'patch') return 'diff'
  if (l === 'yml') return 'yaml'
  return l
}

function tokenizeRegex(
  code: string,
  pattern: RegExp,
  classify: (match: RegExpExecArray, source: string) => string | undefined,
): HighlightToken[] {
  const tokens: HighlightToken[] = []
  let lastIndex = 0
  pattern.lastIndex = 0

  let m: RegExpExecArray | null
  while ((m = pattern.exec(code)) !== null) {
    if (m[0].length === 0) {
      pattern.lastIndex += 1
      continue
    }
    if (m.index > lastIndex) {
      tokens.push({ text: code.slice(lastIndex, m.index) })
    }
    const cls = classify(m, code)
    tokens.push({ text: m[0], cls })
    lastIndex = m.index + m[0].length
  }

  if (lastIndex < code.length) {
    tokens.push({ text: code.slice(lastIndex) })
  }
  return tokens
}

function highlightCode(code: string, rawLang: string): ReactNode {
  if (!code) return null
  if (code.length > MAX_HIGHLIGHT_CHARS) return code

  const lang = normalizeLang(rawLang)

  if (lang === 'diff') {
    const lines = code.split('\n')
    return lines.map((line, idx) => {
      const nl = idx < lines.length - 1 ? '\n' : ''
      if (line.startsWith('+++') || line.startsWith('---')) {
        return <span key={idx} className="yw-code-comment">{line}{nl}</span>
      }
      if (line.startsWith('@@')) {
        return <span key={idx} className="yw-code-diff-hunk">{line}{nl}</span>
      }
      if (line.startsWith('+')) {
        return <span key={idx} className="yw-code-diff-add">{line}{nl}</span>
      }
      if (line.startsWith('-')) {
        return <span key={idx} className="yw-code-diff-del">{line}{nl}</span>
      }
      return <Fragment key={idx}>{line}{nl}</Fragment>
    })
  }

  let tokens: HighlightToken[] | null = null

  if (lang === 'ts' || lang === 'js') {
    const re =
      /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(0x[\da-fA-F]+|0b[01]+|0o[0-7]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?)\b|\b([A-Za-z_$][\w$]*)\b/g
    tokens = tokenizeRegex(code, re, (m, src) => {
      if (m[1]) return 'yw-code-comment'
      if (m[2]) return 'yw-code-string'
      if (m[3]) return 'yw-code-number'
      const word = m[4]
      if (!word) return undefined
      if (TS_KEYWORDS.has(word)) return 'yw-code-keyword'
      if (TS_TYPES.has(word)) return 'yw-code-key'
      if (src.charAt(m.index + word.length) === '(') return 'yw-code-func'
      return undefined
    })
  } else if (lang === 'json') {
    const re =
      /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\]:,])/g
    tokens = tokenizeRegex(code, re, (m, src) => {
      if (m[1]) return 'yw-code-comment'
      if (m[2]) {
        const rest = src.slice(m.index + m[2].length)
        return /^[ \t]*:/.test(rest) ? 'yw-code-key' : 'yw-code-string'
      }
      if (m[3]) return 'yw-code-keyword'
      if (m[4]) return 'yw-code-number'
      if (m[5]) return 'yw-code-punct'
      return undefined
    })
  } else if (lang === 'bash') {
    const re =
      /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*'|`(?:\\.|[^`\\])*`)|(\$\{[^}]+\}|\$[A-Za-z_]\w*|\$[0-9?@#*$!-])|(--?[A-Za-z0-9][\w-]*)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_][\w.-]*)\b/g
    tokens = tokenizeRegex(code, re, (m, src) => {
      if (m[1]) {
        const prev = m.index > 0 ? src.charAt(m.index - 1) : '\n'
        return /[\s;|&(]/.test(prev) ? 'yw-code-comment' : undefined
      }
      if (m[2]) return 'yw-code-string'
      if (m[3]) return 'yw-code-var'
      if (m[4]) {
        const prev = m.index > 0 ? src.charAt(m.index - 1) : ' '
        return /[\s(=]/.test(prev) ? 'yw-code-var' : undefined
      }
      if (m[5]) return 'yw-code-number'
      const word = m[6]
      if (!word) return undefined
      if (SH_KEYWORDS.has(word)) return 'yw-code-keyword'
      if (SH_COMMANDS.has(word)) return 'yw-code-func'
      return undefined
    })
  } else if (lang === 'python') {
    const re =
      /(#[^\n]*)|([rRbBfFuU]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))|(@[A-Za-z_][\w.]*)|\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?j?)\b|\b([A-Za-z_]\w*)\b/g
    tokens = tokenizeRegex(code, re, (m, src) => {
      if (m[1]) return 'yw-code-comment'
      if (m[2]) return 'yw-code-string'
      if (m[3]) return 'yw-code-var'
      if (m[4]) return 'yw-code-number'
      const word = m[5]
      if (!word) return undefined
      if (PY_KEYWORDS.has(word)) return 'yw-code-keyword'
      if (src.charAt(m.index + word.length) === '(') return 'yw-code-func'
      return undefined
    })
  } else if (lang === 'go') {
    const re =
      /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`[^`]*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b([A-Za-z_]\w*)\b/g
    tokens = tokenizeRegex(code, re, (m, src) => {
      if (m[1]) return 'yw-code-comment'
      if (m[2]) return 'yw-code-string'
      if (m[3]) return 'yw-code-number'
      const word = m[4]
      if (!word) return undefined
      if (GO_KEYWORDS.has(word)) return 'yw-code-keyword'
      if (GO_TYPES.has(word)) return 'yw-code-key'
      if (src.charAt(m.index + word.length) === '(') return 'yw-code-func'
      return undefined
    })
  } else if (lang === 'css') {
    const re =
      /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[a-zA-Z-]+)|(--[a-zA-Z0-9-]+)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|deg|fr)?\b)|([a-zA-Z-]+)(?=\s*:)/g
    tokens = tokenizeRegex(code, re, (m) => {
      if (m[1]) return 'yw-code-comment'
      if (m[2]) return 'yw-code-string'
      if (m[3]) return 'yw-code-keyword'
      if (m[4]) return 'yw-code-var'
      if (m[5]) return 'yw-code-number'
      if (m[6]) return 'yw-code-key'
      return undefined
    })
  } else if (lang === 'html') {
    const re =
      /(<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)|(<\/?[A-Za-z][\w:-]*)|(\/?>)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b([A-Za-z_:][\w:.-]*)(?=\s*=)/g
    tokens = tokenizeRegex(code, re, (m) => {
      if (m[1]) return 'yw-code-comment'
      if (m[2]) return 'yw-code-keyword'
      if (m[3]) return 'yw-code-punct'
      if (m[4]) return 'yw-code-string'
      if (m[5]) return 'yw-code-var'
      return undefined
    })
  } else if (lang === 'sql') {
    const re =
      /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*')|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g
    tokens = tokenizeRegex(code, re, (m) => {
      if (m[1]) return 'yw-code-comment'
      if (m[2]) return 'yw-code-string'
      if (m[3]) return 'yw-code-number'
      const word = m[4]?.toUpperCase()
      if (!word) return undefined
      if (SQL_KEYWORDS.has(word)) return 'yw-code-keyword'
      if (SQL_FUNCS.has(word)) return 'yw-code-func'
      return undefined
    })
  } else if (lang === 'yaml') {
    const re =
      /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|([A-Za-z0-9_.-]+)(?=[ \t]*:)|\b(true|false|null|yes|no)\b|\b(\d+(?:\.\d+)?)\b/g
    tokens = tokenizeRegex(code, re, (m, src) => {
      if (m[1]) return 'yw-code-comment'
      if (m[2]) return 'yw-code-string'
      if (m[3]) {
        const lineStart = src.lastIndexOf('\n', m.index - 1) + 1
        const before = src.slice(lineStart, m.index)
        return /^[ \t-]*$/.test(before) ? 'yw-code-key' : undefined
      }
      if (m[4]) return 'yw-code-keyword'
      if (m[5]) return 'yw-code-number'
      return undefined
    })
  }

  if (!tokens) return code

  return tokens.map((tok, idx) =>
    tok.cls ? (
      <span key={idx} className={tok.cls}>
        {tok.text}
      </span>
    ) : (
      <Fragment key={idx}>{tok.text}</Fragment>
    ),
  )
}

function CopyIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" />
      <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" />
    </svg>
  )
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 兜底处理非聚焦窗口或受限环境
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

const CodeBlock = memo(function CodeBlock({
  lang,
  code,
  unclosed,
}: {
  lang: string
  code: string
  unclosed?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const handleCopy = useCallback(() => {
    void copyTextToClipboard(code).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        setCopied(false)
        timerRef.current = null
      }, 1600)
    })
  }, [code])

  const highlighted = useMemo(() => highlightCode(code, lang), [code, lang])
  const displayLang = lang || 'text'

  return (
    <div
      className="yw-code-block"
      data-testid="md-code-block"
      data-lang={displayLang}
      data-streaming-code={unclosed ? 'true' : 'false'}
    >
      <div className="yw-code-header">
        <span className="yw-code-lang">{displayLang}</span>
        <button
          type="button"
          data-testid="btn-copy-code"
          data-copied={copied ? 'true' : 'false'}
          onClick={handleCopy}
          aria-label={copied ? '已复制代码' : '复制代码'}
          className="yw-transition yw-code-copy"
        >
          {copied ? <IconCheck size={12} /> : <CopyIcon size={12} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="yw-code-pre">
        <code>{highlighted}</code>
      </pre>
    </div>
  )
})

function renderBlocks(blocks: BlockNode[], keyPrefix = 'b'): ReactNode {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-${idx}`

    if (block.type === 'code') {
      return <CodeBlock key={key} lang={block.lang} code={block.code} unclosed={block.unclosed} />
    }

    if (block.type === 'heading') {
      const content = renderInline(block.text)
      if (block.level === 1) return <h1 key={key}>{content}</h1>
      if (block.level === 2) return <h2 key={key}>{content}</h2>
      if (block.level === 3) return <h3 key={key}>{content}</h3>
      return <h4 key={key}>{content}</h4>
    }

    if (block.type === 'hr') {
      return <hr key={key} />
    }

    if (block.type === 'blockquote') {
      return <blockquote key={key}>{renderBlocks(block.blocks, `${key}-q`)}</blockquote>
    }

    if (block.type === 'list') {
      const children = block.items.map((item, itemIdx) => (
        <li key={`${key}-li-${itemIdx}`}>
          {renderInline(item.text)}
          {item.children.length > 0 && renderBlocks(item.children, `${key}-li-${itemIdx}-c`)}
        </li>
      ))
      if (block.ordered) {
        return (
          <ol key={key} start={block.start !== 1 ? block.start : undefined}>
            {children}
          </ol>
        )
      }
      return <ul key={key}>{children}</ul>
    }

    if (block.type === 'table') {
      return (
        <div key={key} className="yw-md-table-wrap">
          <table className="yw-md-table">
            <thead>
              <tr>
                {block.headers.map((header, colIdx) => {
                  const align = block.alignments[colIdx]
                  return (
                    <th key={colIdx} style={align ? { textAlign: align } : undefined}>
                      {renderInline(header)}
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {row.map((cell, colIdx) => {
                    const align = block.alignments[colIdx]
                    return (
                      <td key={colIdx} style={align ? { textAlign: align } : undefined}>
                        {renderInline(cell)}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }

    return <p key={key}>{renderInline(block.text)}</p>
  })
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  streaming = false,
  compact = false,
  className,
}: MarkdownRendererProps) {
  const blocks = useMemo(() => parseBlocks(content), [content])

  if (blocks.length === 0) return null

  return (
    <div
      data-testid={compact ? 'md-content-compact' : 'md-content'}
      data-streaming={streaming ? 'true' : 'false'}
      className={['yw-md', compact ? 'yw-md-compact' : '', className ?? ''].filter(Boolean).join(' ')}
    >
      {renderBlocks(blocks)}
    </div>
  )
})
