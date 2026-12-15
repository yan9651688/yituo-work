import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_MAX_LINES = 400
export const DEFAULT_MAX_BYTES = 12 * 1024

export interface TruncationOptions {
  maxLines?: number
  maxBytes?: number
}

export interface TruncationResult {
  content: string
  truncated: boolean
  truncatedBy: 'lines' | 'bytes' | null
  totalLines: number
  totalBytes: number
  outputLines: number
  outputBytes: number
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function lineCount(buf: Buffer): number {
  let count = 1
  for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) count++
  return count
}

function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80
}

function result(buf: Buffer, kept: Buffer, truncatedBy: TruncationResult['truncatedBy']): TruncationResult {
  const totalLines = lineCount(buf)
  return {
    content: kept.toString('utf8'),
    truncated: truncatedBy !== null,
    truncatedBy,
    totalLines,
    totalBytes: buf.length,
    outputLines: kept === buf ? totalLines : lineCount(kept),
    outputBytes: kept.length,
  }
}

export function truncateHead(input: string | Buffer, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const buf = typeof input === 'string' ? Buffer.from(input) : input
  let end = Math.min(buf.length, maxBytes)
  const head = buf.subarray(0, end)
  let newline = -1
  for (let i = 1; i <= maxLines; i++) {
    const next = head.indexOf(10, newline + 1)
    if (next === -1) break
    newline = next
    if (i === maxLines) return result(buf, head.subarray(0, newline), 'lines')
  }
  if (end === buf.length) return result(buf, buf, null)
  if (buf[end] !== 10 && newline !== -1) end = newline
  while (end > 0 && isContinuationByte(buf[end]!)) end--
  return result(buf, head.subarray(0, end), 'bytes')
}

export function truncateTail(input: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const buf = Buffer.from(input)
  let start = Math.max(0, buf.length - maxBytes)
  while (start < buf.length && isContinuationByte(buf[start]!)) start++
  const tail = buf.subarray(start)
  let end = tail.length
  for (let i = 1; end > 0 && i <= maxLines; i++) {
    end = tail.lastIndexOf(10, end - 1)
    if (end === -1) break
    if (i === maxLines) {
      if (tail.at(-1) !== 10) return result(buf, tail.subarray(end + 1), 'lines')
      const previous = end > 0 ? tail.lastIndexOf(10, end - 1) : -1
      return result(buf, tail.subarray(previous + 1, -1), 'lines')
    }
  }
  return start > 0 ? result(buf, tail, 'bytes') : result(buf, buf, null)
}

export function persistTruncatedOutput(
  artifactDir: string,
  prefix: string,
  toolCallId: string,
  fullContent: string | Buffer,
): string {
  mkdirSync(artifactDir, { recursive: true })
  const safeId = toolCallId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
  const filePath = join(artifactDir, `${prefix}-${safeId}-${randomUUID()}.log`)
  writeFileSync(filePath, fullContent, { flag: 'wx', mode: 0o600 })
  return filePath
}
