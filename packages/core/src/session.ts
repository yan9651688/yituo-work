/**
 * 树状 JSONL v3 会话存储（靠近 pi-coding-agent SessionManager 设计）
 *
 * 特性：
 * - Append-only 单行 JSON 写入，每次追加即时落盘，强杀进程后只可能影响最后半行；
 * - 加载时自动跳过末尾残缺行并无损恢复到最后一个有效叶子节点；
 * - 所有节点以 id / parentId 形成有向树，支持原地分叉（branch）和结构化压缩检查点（compaction）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import type {
  CanonicalMessage,
  Delegation,
  RouteEventPayload,
  StopReason,
  TurnReceipt,
  ThinkingLevel,
  Usage,
  Vendor,
  WorkingMemory,
} from './types'

export const SESSION_FORMAT_VERSION = 3

export interface SessionHeader {
  type: 'session'
  version: number
  id: string
  cwd: string
  title?: string
  timestamp: string
  parentSession?: string
}

export interface SessionEntryBase {
  type: string
  id: string
  parentId: string | null
  timestamp: string
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: 'message'
  message: CanonicalMessage
}

export interface ModelChangeEntry extends SessionEntryBase {
  type: 'model_change'
  vendor: Vendor
  modelId: string
  tokenId: string
  tokenLabel: string
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
  type: 'thinking_level_change'
  thinkingLevel: ThinkingLevel
}

export interface WorkingMemoryEntry extends SessionEntryBase {
  type: 'working_memory'
  memory: WorkingMemory
}

export interface CompactionEntry extends SessionEntryBase {
  type: 'compaction'
  summary: string
  firstKeptEntryId: string
  tokensBefore: number
  /** 压缩完成后等效上下文估算 tokens（向后兼容旧版 JSONL） */
  tokensAfter?: number
  /** 本次被压缩进摘要的早期消息条数（向后兼容旧版 JSONL） */
  summarizedCount?: number
  /** 摘要生成来源：AI 摘要模型或本地确定性降级 */
  summarySource?: 'llm' | 'deterministic'
  /** 生成本次摘要所用模型 ID（仅 llm 模式） */
  summaryModel?: string
  summaryTokens?: number
  mode: 'client-pi' | 'responses-compact'
  /** 仅用于 E3 对照实验：记录 Responses /compact 返回的不透明加密项 */
  opaqueItems?: unknown[]
  readFiles: string[]
  modifiedFiles: string[]
}

export interface UsageEntry extends SessionEntryBase {
  type: 'usage'
  kind: string
  vendor: Vendor
  modelId: string
  tokenLabel: string
  usage: Usage
}

export interface RouteEntry extends SessionEntryBase {
  type: 'route'
  route: RouteEventPayload
  delegation?: Delegation
}

interface RunEndEntry extends SessionEntryBase {
  type: 'run_end'
  stopReason: StopReason
}

export interface CustomEntry extends SessionEntryBase {
  type: 'custom'
  customType: string
  data: Record<string, unknown>
}

export type SessionEntry =
  | SessionMessageEntry
  | ModelChangeEntry
  | ThinkingLevelChangeEntry
  | WorkingMemoryEntry
  | CompactionEntry
  | UsageEntry
  | RouteEntry
  | RunEndEntry
  | CustomEntry

function isTestCommand(command: unknown): boolean {
  if (typeof command !== 'string' || /[;&|\n]/.test(command)) return false
  return /^(?:(?:bun|npm|yarn|pnpm)(?: run)? test(?:[: -]|$)|(?:npx |bunx )?(?:vitest|jest|pytest|playwright test)\b|python3? -m (?:pytest|unittest)\b|node --test\b|(?:go|cargo|deno) test\b)/.test(command.trim())
}

function shortEntryId(): string {
  return randomBytes(4).toString('hex')
}

export interface SessionLoadStats {
  totalLines: number
  validEntries: number
  corruptedLinesSkipped: number
}

export class SessionStore {
  readonly header: SessionHeader
  readonly filePath: string
  private readonly entriesById = new Map<string, SessionEntry>()
  private readonly orderedEntries: SessionEntry[] = []
  private leafId: string | null = null
  private needsNewline = false
  readonly loadStats: SessionLoadStats

  private constructor(
    filePath: string,
    header: SessionHeader,
    entries: SessionEntry[],
    loadStats: SessionLoadStats,
  ) {
    this.filePath = filePath
    this.header = header
    this.loadStats = loadStats
    for (const entry of entries) {
      this.entriesById.set(entry.id, entry)
      this.orderedEntries.push(entry)
      this.leafId = entry.id
    }
  }

  /** 创建新树状 JSONL 会话文件 */
  static create(filePath: string, cwd: string, options?: { id?: string; title?: string; parentSession?: string }): SessionStore {
    const header: SessionHeader = {
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: options?.id ?? randomUUID(),
      cwd,
      title: options?.title,
      timestamp: new Date().toISOString(),
      ...(options?.parentSession ? { parentSession: options.parentSession } : {}),
    }
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, `${JSON.stringify(header)}\n`, 'utf8')
    return new SessionStore(filePath, header, [], {
      totalLines: 1,
      validEntries: 0,
      corruptedLinesSkipped: 0,
    })
  }

  /** 打开并容错恢复已有 JSONL 会话文件（跳过崩溃导致的半截尾部行） */
  static open(filePath: string): SessionStore {
    if (!existsSync(filePath)) {
      throw new Error(`会话文件不存在：${filePath}`)
    }
    const raw = readFileSync(filePath, 'utf8')
    const lines = raw.split('\n').filter((line) => line.trim().length > 0)
    if (lines.length === 0) {
      throw new Error(`会话文件为空：${filePath}`)
    }

    let header: SessionHeader | undefined
    const entries: SessionEntry[] = []
    let corruptedLinesSkipped = 0

    for (let i = 0; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]!) as SessionHeader | SessionEntry
        if (i === 0 && parsed.type === 'session') {
          header = parsed
        } else if (parsed && typeof parsed === 'object' && 'id' in parsed && 'type' in parsed) {
          entries.push(parsed as SessionEntry)
        } else {
          corruptedLinesSkipped++
        }
      } catch {
        corruptedLinesSkipped++
      }
    }

    if (!header) {
      throw new Error(`会话头损坏或缺失：${filePath}`)
    }

    const session = new SessionStore(filePath, header, entries, {
      totalLines: lines.length,
      validEntries: entries.length,
      corruptedLinesSkipped,
    })
    session.needsNewline = !raw.endsWith('\n')
    return session
  }

  get currentLeafId(): string | null {
    return this.leafId
  }

  get entries(): readonly SessionEntry[] {
    return this.orderedEntries
  }

  getEntry(id: string): SessionEntry | undefined {
    return this.entriesById.get(id)
  }

  /** 切换叶子指针到任意历史节点，后续 append 将从此原地分叉 */
  branch(targetEntryId: string | null): void {
    if (targetEntryId !== null && !this.entriesById.has(targetEntryId)) {
      throw new Error(`无法分叉：未找到节点 ${targetEntryId}`)
    }
    this.leafId = targetEntryId
  }

  private appendEntry<T extends SessionEntry>(partial: Omit<T, 'id' | 'parentId' | 'timestamp'>): T {
    const entry = {
      ...partial,
      id: shortEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
    } as T
    const separator = this.needsNewline ? '\n' : ''
    appendFileSync(this.filePath, `${separator}${JSON.stringify(entry)}\n`, 'utf8')
    this.needsNewline = false
    this.entriesById.set(entry.id, entry)
    this.orderedEntries.push(entry)
    this.leafId = entry.id
    return entry
  }

  /** 落盘前剥离带 attachments 的用户消息中的 ImageBlock base64，确保 JSONL 轻量可秒开 */
  private sanitizeMessageForStorage(message: CanonicalMessage): CanonicalMessage {
    if (
      message.role === 'user' &&
      message.attachments &&
      message.attachments.length > 0 &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'image')
    ) {
      const textBlocks = message.content.filter((block) => block.type === 'text')
      return {
        ...message,
        content: textBlocks.length === 0 ? '' : textBlocks,
      }
    }
    return message
  }

  appendMessage(message: CanonicalMessage): SessionMessageEntry {
    const sanitized = this.sanitizeMessageForStorage(message)
    return this.appendEntry<SessionMessageEntry>({ type: 'message', message: sanitized })
  }

  appendModelChange(vendor: Vendor, modelId: string, tokenId: string, tokenLabel: string): ModelChangeEntry {
    return this.appendEntry<ModelChangeEntry>({
      type: 'model_change',
      vendor,
      modelId,
      tokenId,
      tokenLabel,
    })
  }

  appendThinkingLevelChange(thinkingLevel: ThinkingLevel): ThinkingLevelChangeEntry {
    return this.appendEntry<ThinkingLevelChangeEntry>({
      type: 'thinking_level_change',
      thinkingLevel,
    })
  }

  appendWorkingMemory(memory: WorkingMemory): WorkingMemoryEntry {
    return this.appendEntry<WorkingMemoryEntry>({
      type: 'working_memory',
      memory,
    })
  }

  appendCompaction(input: Omit<CompactionEntry, 'type' | 'id' | 'parentId' | 'timestamp'>): CompactionEntry {
    return this.appendEntry<CompactionEntry>({
      type: 'compaction',
      ...input,
    })
  }

  appendUsage(kind: string, vendor: Vendor, modelId: string, tokenLabel: string, usage: Usage): UsageEntry {
    return this.appendEntry<UsageEntry>({
      type: 'usage',
      kind,
      vendor,
      modelId,
      tokenLabel,
      usage,
    })
  }

  appendRoute(route: RouteEventPayload, delegation?: Delegation): RouteEntry {
    return this.appendEntry<RouteEntry>({ type: 'route', route, delegation })
  }

  appendRunEnd(stopReason: StopReason): void {
    this.appendEntry<RunEndEntry>({ type: 'run_end', stopReason })
  }

  latestTurn(): SessionEntry[] {
    const path = this.getPathToLeaf()
    const start = path.findLastIndex(e => e.type === 'message' && e.message.role === 'user' && e.message.intent !== 'steer')
    return start === -1 ? [] : path.slice(start)
  }

  getTurnReceipt(entries: readonly SessionEntry[] = this.latestTurn()): TurnReceipt | undefined {
    if (!entries.length) return
    const calls: TurnReceipt['calls'] = []
    let stopReason: StopReason | undefined
    let route: RouteEventPayload | undefined
    let verify: Delegation['verify'] | undefined
    let changed = false
    let tested = false
    for (const entry of entries) {
      if (entry.type === 'route') {
        route = entry.route
        verify = entry.delegation?.verify
        stopReason = undefined
      } else if (entry.type === 'run_end') {
        stopReason = entry.stopReason
      } else if (entry.type === 'usage' && entry.kind !== 'manual_compaction' && stopReason !== 'stop') {
        const { kind, modelId, tokenLabel, usage } = entry
        calls.push({ kind, modelId, tokenLabel, usage })
      } else if (entry.type === 'message' && entry.message.role === 'user') {
        stopReason = undefined
      } else if (entry.type === 'message' && entry.message.role === 'toolResult') {
        const { toolName, isError, details } = entry.message
        if ((toolName === 'edit' || toolName === 'write') && !isError && (details?.changed ?? (details?.created || String(details?.patch).includes('@@')))) {
          changed = true
          tested = false
        }
        if (toolName === 'bash' && isTestCommand(details?.command)) tested = !isError && details?.exitCode === 0
      } else if (entry.type === 'message' && entry.message.role === 'assistant') {
        const msg = entry.message
        const tools = msg.content.flatMap(block => block.type === 'toolCall' ? [block.name] : [])
        calls.push({ kind: 'assistant', modelId: msg.model, tokenLabel: msg.tokenLabel ?? '', usage: msg.usage,
          ...(tools.length ? { tools: [...new Set(tools)] } : {}) })
        stopReason = msg.stopReason
      }
    }
    const pendingVerification = verify === 'test' && !tested ? 'test' : verify === 'change' && !changed ? 'change' : undefined
    return { calls, route, stopReason, pendingVerification, canContinue: stopReason !== 'stop' || !!pendingVerification }
  }

  appendCustom(customType: string, data: Record<string, unknown>): CustomEntry {
    return this.appendEntry<CustomEntry>({
      type: 'custom',
      customType,
      data,
    })
  }

  /** 从当前叶子沿 parentId 回溯至根，返回按时间正序排列的活跃路径 */
  getPathToLeaf(fromLeafId: string | null = this.leafId): SessionEntry[] {
    const path: SessionEntry[] = []
    let cursor = fromLeafId
    const visited = new Set<string>()
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      const entry = this.entriesById.get(cursor)
      if (!entry) break
      path.push(entry)
      cursor = entry.parentId
    }
    path.reverse()
    return path
  }

  /** 读取当前活跃路径上的最新工作记忆卡 */
  getLatestWorkingMemory(): WorkingMemory | undefined {
    const path = this.getPathToLeaf()
    for (let i = path.length - 1; i >= 0; i--) {
      const entry = path[i]!
      if (entry.type === 'working_memory') return entry.memory
    }
    return undefined
  }

  /** 读取当前活跃路径上的最新模型选择 */
  getLatestModelChange(): ModelChangeEntry | undefined {
    const path = this.getPathToLeaf()
    for (let i = path.length - 1; i >= 0; i--) {
      const entry = path[i]!
      if (entry.type === 'model_change') return entry
    }
    return undefined
  }

  /**
   * 依据树状路径与最新 CompactionEntry 构建送往模型的规范消息列表。
   * - 最新 compaction 之前的消息折叠为一条结构化摘要消息；
   * - 保留从 firstKeptEntryId 到 compaction 之前的消息，以及 compaction 之后的全部消息。
   */
  buildProjectedMessages(): {
    messages: CanonicalMessage[]
    latestCompaction?: CompactionEntry
  } {
    const path = this.getPathToLeaf()
    let latestCompactionIdx = -1
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i]!.type === 'compaction') {
        latestCompactionIdx = i
        break
      }
    }

    if (latestCompactionIdx === -1) {
      const messages: CanonicalMessage[] = []
      for (const entry of path) {
        if (entry.type === 'message') messages.push(entry.message)
      }
      return { messages }
    }

    const compaction = path[latestCompactionIdx] as CompactionEntry
    const messages: CanonicalMessage[] = []

    // 保留最初的 system prompt（如果存在）
    for (let i = 0; i < latestCompactionIdx; i++) {
      const entry = path[i]!
      if (entry.type === 'message' && entry.message.role === 'system') {
        messages.push(entry.message)
        break
      }
    }

    // 注入压缩摘要
    if (compaction.summary.trim()) {
      const filesSection = [
        compaction.readFiles.length ? `已读文件：${compaction.readFiles.join(', ')}` : '',
        compaction.modifiedFiles.length ? `已改文件：${compaction.modifiedFiles.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n')
      messages.push({
        role: 'user',
        content: `[Earlier conversation summary]\n${compaction.summary}${filesSection ? `\n\n${filesSection}` : ''}`,
        timestamp: Date.parse(compaction.timestamp) || Date.now(),
      })
    }

    // 附加 firstKeptEntryId 起的保留区（排除 system 重复）
    if (compaction.firstKeptEntryId !== compaction.id) {
      const keptStartIdx = path.findIndex((e) => e.id === compaction.firstKeptEntryId)
      if (keptStartIdx !== -1 && keptStartIdx < latestCompactionIdx) {
        for (let i = keptStartIdx; i < latestCompactionIdx; i++) {
          const entry = path[i]!
          if (entry.type === 'message' && entry.message.role !== 'system') {
            messages.push(entry.message)
          }
        }
      }
    }

    // 附加 compaction 之后的全部消息
    for (let i = latestCompactionIdx + 1; i < path.length; i++) {
      const entry = path[i]!
      if (entry.type === 'message') {
        messages.push(entry.message)
      }
    }

    return { messages, latestCompaction: compaction }
  }
}
