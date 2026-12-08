/**
 * 工具输出双阈值截断与落盘索引（靠近 pi-coding-agent/tools/truncate.ts）
 * 默认限制：2000 行 或 50KB，先触发者生效；超限时把完整输出落盘供按需分片 read。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_MAX_LINES = 2000
export const DEFAULT_MAX_BYTES = 50 * 1024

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

/** 头部保留截断（适用于 read） */
export function truncateHead(input: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const totalBytes = Buffer.byteLength(input, 'utf8')
  const lines = input.split('\n')
  const totalLines = lines.length

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content: input,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
    }
  }

  const kept: string[] = []
  let outputBytes = 0
  let truncatedBy: 'lines' | 'bytes' = 'lines'

  for (let i = 0; i < lines.length; i++) {
    if (kept.length >= maxLines) {
      truncatedBy = 'lines'
      break
    }
    const line = lines[i]!
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes'
      if (kept.length === 0) {
        // 单行超限：按字节切出有效 UTF-8 前缀
        const slice = Buffer.from(line, 'utf8').subarray(0, maxBytes).toString('utf8')
        kept.push(slice)
        outputBytes = Buffer.byteLength(slice, 'utf8')
      }
      break
    }
    kept.push(line)
    outputBytes += lineBytes
  }

  return {
    content: kept.join('\n'),
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes,
  }
}

/** 尾部保留截断（适用于 bash，优先保留末尾报错与最终结果） */
export function truncateTail(input: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const totalBytes = Buffer.byteLength(input, 'utf8')
  const lines = input.split('\n')
  const totalLines = lines.length

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content: input,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
    }
  }

  const kept: string[] = []
  let outputBytes = 0
  let truncatedBy: 'lines' | 'bytes' = 'lines'

  for (let i = lines.length - 1; i >= 0; i--) {
    if (kept.length >= maxLines) {
      truncatedBy = 'lines'
      break
    }
    const line = lines[i]!
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes'
      if (kept.length === 0) {
        const buf = Buffer.from(line, 'utf8')
        const slice = buf.subarray(Math.max(0, buf.length - maxBytes)).toString('utf8')
        kept.push(slice)
        outputBytes = Buffer.byteLength(slice, 'utf8')
      }
      break
    }
    kept.unshift(line)
    outputBytes += lineBytes
  }

  return {
    content: kept.join('\n'),
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes,
  }
}

/** 把超限的完整工具输出落盘并返回可读文件路径索引 */
export function persistTruncatedOutput(
  artifactDir: string,
  prefix: string,
  toolCallId: string,
  fullContent: string,
): string {
  mkdirSync(artifactDir, { recursive: true })
  const safeId = toolCallId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
  const filePath = join(artifactDir, `${prefix}-${safeId}-${Date.now()}.log`)
  writeFileSync(filePath, fullContent, 'utf8')
  return filePath
}
