/**
 * 双层记忆引擎：
 * 1. 工作记忆（Working Memory）：随单个复杂任务维护的结构化状态卡（目标、已拍板决策、改动文件、未解问题），
 *    在跨 Codex / Claude / DeepSeek 切模型接力时提供低成本高信噪比锚点。
 * 2. 跨会话全局记忆（Global Memory）：跨线程持久化的个人偏好、项目约定与关键事实，
 *    支持 `auto`（自动入库可随时编辑删除）与 `confirm`（候选待人工确认）两种沉淀模式。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import type {
  AssistantMessage,
  CanonicalMessage,
  GlobalMemoryItem,
  GlobalMemoryMode,
  ToolResultMessage,
  WorkingMemory,
} from './types'

export function createEmptyWorkingMemory(goal = ''): WorkingMemory {
  return {
    goal,
    decisions: [],
    modifiedFiles: [],
    openQuestions: [],
    updatedAt: new Date().toISOString(),
  }
}

function dedupePush(list: string[], item: string, maxItems = 12): string[] {
  const trimmed = item.trim()
  if (!trimmed) return list
  const filtered = list.filter((x) => x !== trimmed)
  filtered.push(trimmed)
  return filtered.slice(-maxItems)
}

/**
 * 确定性增量更新工作记忆卡（零额外 LLM 成本）：
 * - 从首条 user 提示锁定任务目标；
 * - 从 edit/write 工具结果记录真实修改文件；
 * - 从助手文本提取显式决策标记（`决定`/`采用`/`方案`/`Decision:`）与未解问题（`待确认`/`TODO`/`失败`）。
 */
export function updateWorkingMemoryFromTurn(
  prev: WorkingMemory,
  turn: {
    userText?: string
    assistant?: AssistantMessage
    toolResults?: readonly ToolResultMessage[]
  },
): WorkingMemory {
  let goal = prev.goal
  let decisions = [...prev.decisions]
  let modifiedFiles = [...prev.modifiedFiles]
  let openQuestions = [...prev.openQuestions]

  if (turn.userText && turn.userText.trim()) {
    const cleanUser = turn.userText.trim().replace(/\s+/g, ' ')
    if (!goal) {
      goal = cleanUser.slice(0, 180)
    } else if (/改用|改为|必须|不要|constraint|decision|要求/i.test(cleanUser)) {
      decisions = dedupePush(decisions, `用户约束：${cleanUser.slice(0, 140)}`)
    }
  }

  if (turn.toolResults) {
    for (const tr of turn.toolResults) {
      const pathVal = typeof tr.details?.path === 'string' ? tr.details.path : undefined
      if (!tr.isError && pathVal && (tr.toolName === 'write' || tr.toolName === 'edit')) {
        modifiedFiles = dedupePush(modifiedFiles, pathVal, 30)
      }
      if (tr.isError) {
        const errText = tr.content
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join(' ')
          .trim()
          .slice(0, 140)
        if (errText) {
          openQuestions = dedupePush(openQuestions, `${tr.toolName} 失败：${errText}`, 8)
        }
      } else if (tr.toolName === 'bash' && /pass|passed|全绿|0 failed/i.test(tr.content.map((b) => (b.type === 'text' ? b.text : '')).join(' '))) {
        // 测试通过时清理旧的 bash 失败问题
        openQuestions = openQuestions.filter((q) => !q.startsWith('bash 失败：'))
      }
    }
  }

  if (turn.assistant) {
    const text = turn.assistant.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim().replace(/^[-*•]\s*/, '')
      if (!line || line.length < 6) continue
      if (/^(决定|已决定|结论|根因|修复方案|Decision|Root cause|Fix)[:：]/i.test(line)) {
        decisions = dedupePush(decisions, line.slice(0, 160))
      } else if (/^(未解|待确认|风险|TODO|Open question)[:：]/i.test(line)) {
        openQuestions = dedupePush(openQuestions, line.slice(0, 160), 8)
      }
    }
  }

  return {
    goal,
    decisions,
    modifiedFiles,
    openQuestions,
    updatedAt: new Date().toISOString(),
  }
}

/** 将工作记忆卡渲染为紧凑注入片段，最小化额外 Token 消耗 */
export function renderWorkingMemoryBlock(memory: WorkingMemory): string {
  const lines: string[] = ['<working_memory>']
  if (memory.goal) lines.push(`目标：${memory.goal}`)
  if (memory.decisions.length > 0) {
    lines.push('已拍板决策：')
    for (const d of memory.decisions) lines.push(`- ${d}`)
  }
  if (memory.modifiedFiles.length > 0) {
    lines.push(`已改动文件：${memory.modifiedFiles.join(', ')}`)
  }
  if (memory.openQuestions.length > 0) {
    lines.push('未解问题：')
    for (const q of memory.openQuestions) lines.push(`- ${q}`)
  }
  lines.push('</working_memory>')
  return lines.join('\n')
}

interface GlobalMemoryFile {
  version: 1
  mode: GlobalMemoryMode
  items: GlobalMemoryItem[]
}

export class GlobalMemoryStore {
  private readonly filePath: string
  private mode: GlobalMemoryMode
  private items: GlobalMemoryItem[] = []

  constructor(filePath: string, defaultMode: GlobalMemoryMode = 'auto') {
    this.filePath = filePath
    this.mode = defaultMode
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<GlobalMemoryFile>
        if (parsed.mode === 'auto' || parsed.mode === 'confirm') this.mode = parsed.mode
        if (Array.isArray(parsed.items)) this.items = parsed.items
      } catch {
        // 文件损坏时保底空库
      }
    }
  }

  getMode(): GlobalMemoryMode {
    return this.mode
  }

  setMode(mode: GlobalMemoryMode): void {
    this.mode = mode
    this.save()
  }

  list(filter?: { projectPath?: string; includePending?: boolean }): GlobalMemoryItem[] {
    return this.items.filter((item) => {
      if (!filter?.includePending && item.status !== 'active') return false
      if (filter?.projectPath && item.scope === 'project' && item.projectPath !== filter.projectPath) {
        return false
      }
      return true
    })
  }

  /** 新增或提议一条全局记忆（依据沉淀模式自动决定 active 或 pending） */
  record(input: {
    scope: GlobalMemoryItem['scope']
    projectPath?: string
    category: GlobalMemoryItem['category']
    content: string
    sourceSessionId?: string
    forceActive?: boolean
  }): GlobalMemoryItem {
    const normalized = input.content.trim()
    const existing = this.items.find(
      (i) => i.content === normalized && i.scope === input.scope && i.projectPath === input.projectPath,
    )
    if (existing) {
      existing.updatedAt = new Date().toISOString()
      if (input.forceActive) existing.status = 'active'
      this.save()
      return existing
    }
    const now = new Date().toISOString()
    const item: GlobalMemoryItem = {
      id: randomUUID().slice(0, 8),
      scope: input.scope,
      projectPath: input.projectPath,
      category: input.category,
      content: normalized,
      status: input.forceActive || this.mode === 'auto' ? 'active' : 'pending',
      sourceSessionId: input.sourceSessionId,
      createdAt: now,
      updatedAt: now,
    }
    this.items.push(item)
    this.save()
    return item
  }

  approve(id: string): boolean {
    const target = this.items.find((i) => i.id === id)
    if (!target) return false
    target.status = 'active'
    target.updatedAt = new Date().toISOString()
    this.save()
    return true
  }

  update(id: string, content: string): boolean {
    const target = this.items.find((i) => i.id === id)
    if (!target) return false
    target.content = content.trim()
    target.updatedAt = new Date().toISOString()
    this.save()
    return true
  }

  remove(id: string): boolean {
    const before = this.items.length
    this.items = this.items.filter((i) => i.id !== id)
    if (this.items.length === before) return false
    this.save()
    return true
  }

  /** 从最近一轮对话提取可跨会话沉淀的长期偏好/项目约定（轻量规则萃取） */
  extractFromMessages(messages: readonly CanonicalMessage[], projectPath: string, sessionId: string): GlobalMemoryItem[] {
    const added: GlobalMemoryItem[] = []
    for (const msg of messages) {
      if (msg.role !== 'user') continue
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim()
        if (/^(记住|以后都|全局偏好|项目约定|请始终|不要再)[:：]?/.test(line) && line.length >= 6) {
          const item = this.record({
            scope: /项目约定/.test(line) ? 'project' : 'global',
            projectPath: /项目约定/.test(line) ? projectPath : undefined,
            category: /项目约定/.test(line) ? 'convention' : 'preference',
            content: line.replace(/^(记住|以后都|全局偏好|项目约定)[:：]\s*/, ''),
            sourceSessionId: sessionId,
          })
          added.push(item)
        }
      }
    }
    return added
  }

  /** 渲染用于系统提示词的跨会话全局记忆块 */
  renderForSystemPrompt(projectPath?: string): string {
    const active = this.list({ projectPath, includePending: false })
    if (active.length === 0) return ''
    const lines = ['<global_memory>']
    for (const item of active.slice(-15)) {
      const scopeTag = item.scope === 'project' ? '项目' : '全局'
      lines.push(`- [${scopeTag}] ${item.content}`)
    }
    lines.push('</global_memory>')
    return lines.join('\n')
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const payload: GlobalMemoryFile = {
      version: 1,
      mode: this.mode,
      items: this.items,
    }
    const tmp = `${this.filePath}.tmp`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmp, this.filePath)
  }
}
