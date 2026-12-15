import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { estimateTextTokens } from './types'
import { hasSensitiveValue, memoryKey } from './memory-text'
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
      if (!tr.isError && tr.details?.changed !== false && pathVal && (tr.toolName === 'write' || tr.toolName === 'edit')) {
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
    ...(prev.nextStep ? { nextStep: prev.nextStep } : {}),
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
  if (memory.nextStep) lines.push('下一步：' + memory.nextStep)
  lines.push('</working_memory>')
  return lines.join('\n')
}

interface GlobalMemoryFile {
  version: 1
  mode: GlobalMemoryMode
  items: GlobalMemoryItem[]
}

type MemoryInput = Pick<GlobalMemoryItem, 'scope' | 'projectPath' | 'category' | 'content' | 'sourceSessionId'> & {
  forceActive?: boolean
}

function isMemoryFile(value: unknown): value is GlobalMemoryFile {
  if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1) return false
  if (!('mode' in value) || (value.mode !== 'auto' && value.mode !== 'confirm' && value.mode !== 'off')) return false
  if (!('items' in value) || !Array.isArray(value.items)) return false
  const ids = new Set<string>()
  for (const item of value.items) {
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id)) return false
    if (item.scope !== 'global' && item.scope !== 'project') return false
    if (item.projectPath !== undefined && typeof item.projectPath !== 'string') return false
    if (item.sourceSessionId !== undefined && typeof item.sourceSessionId !== 'string') return false
    if (!['preference', 'architecture', 'convention', 'fact'].includes(item.category)) return false
    if (item.status !== 'active' && item.status !== 'pending') return false
    if (typeof item.content !== 'string' || typeof item.createdAt !== 'string' || typeof item.updatedAt !== 'string') return false
    ids.add(item.id)
  }
  return true
}

const codeFence = /`{3,}|~{3,}/

function contentError(content: string): string | undefined {
  if (!content) return '请输入记忆内容'
  if (content.length > 500) return '记忆不能超过 500 字'
  if (hasSensitiveValue(content)) return '请移除密码或密钥'
  if (codeFence.test(content)) return '请移除代码块'
}

function sameMemory(item: GlobalMemoryItem, input: MemoryInput): boolean {
  return item.scope === input.scope && memoryKey(item.content) === memoryKey(input.content) &&
    (item.scope === 'global' || item.projectPath === input.projectPath)
}

function newItem(input: MemoryInput, mode: GlobalMemoryMode): GlobalMemoryItem {
  const now = new Date().toISOString()
  return {
    id: randomUUID(),
    scope: input.scope,
    projectPath: input.scope === 'project' ? input.projectPath : undefined,
    category: input.category,
    content: input.content,
    status: input.forceActive || mode !== 'confirm' ? 'active' : 'pending',
    sourceSessionId: input.sourceSessionId,
    createdAt: now,
    updatedAt: now,
  }
}

function* memoryCandidates(text: string, projectPath: string, sourceSessionId: string): Generator<MemoryInput> {
  let fence = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (fence) {
      if (line.startsWith(fence) && /^(`+|~+)$/.test(line)) fence = ''
      continue
    }
    const marker = line.match(/^(?:`{3,}|~{3,})/)
    if (marker) {
      fence = marker[0]
      continue
    }
    if (/^(?: {4}|\t)/.test(raw) || /[?？]$/.test(line)) continue
    const instruction = line.replace(/^[-*•]\s+/, '')
    const body = instruction.replace(/^(?:请你?)?(?:帮我)?(?:记住|记下)(?!了?吗)[：:，,\s]*/, '')
    const label = /^(?:(?:本|当前|该|这个|此)?(?:项目|仓库)约定|全局偏好)[：:，,\s]*/
    const preference = /^(?:我的偏好|我更?(?:偏好|喜欢|习惯)|我希望你(?:以后|今后|每次|始终|默认))/
    const recurring = /^(?:请?(?:以后|今后)(?:都|请|统一|优先|始终|默认|一律|用|回复|回答)|请始终|不要再)/
    if (instruction === body && !label.test(body) && !preference.test(body) && !recurring.test(body)) continue
    const project = /(?:本|当前|该|这个|此)(?:项目|仓库)|(?:项目|仓库)约定/.test(body)
    if (project && !projectPath.trim()) continue
    const content = body.replace(label, '').trim()
    if (content.length < 2 || contentError(content)) continue
    yield {
      scope: project ? 'project' : 'global',
      projectPath: project ? projectPath : undefined,
      category: project ? 'convention' : 'preference',
      content,
      sourceSessionId,
    }
  }
}

function keywords(text: string): Set<string> {
  const terms = new Set<string>()
  for (const match of text.toLowerCase().matchAll(/[a-z0-9_]{2,}|(?=(\p{Script=Han}{2}))/gu)) {
    terms.add(match[1] ?? match[0])
  }
  return terms
}

export class GlobalMemoryStore {
  private state: GlobalMemoryFile
  private persisted?: string
  private readonly readError?: string
  private readonly removed = new Map<string, { item: GlobalMemoryItem; index: number; timer: NodeJS.Timeout }>()

  constructor(private readonly filePath: string, defaultMode: GlobalMemoryMode = 'auto') {
    this.state = { version: 1, mode: defaultMode, items: [] }
    if (!existsSync(filePath)) return
    try {
      this.persisted = readFileSync(filePath, 'utf8')
      const parsed: unknown = JSON.parse(this.persisted)
      if (isMemoryFile(parsed)) {
        this.state = parsed
        return
      }
    } catch {
      this.readError = '记忆文件无法读取，已保留原文件'
      return
    }
    this.readError = '记忆格式异常，已保留原文件'
  }

  get loadError(): string | undefined {
    return this.readError
  }

  getMode(): GlobalMemoryMode {
    return this.state.mode
  }

  setMode(mode: GlobalMemoryMode): void {
    if (mode === this.state.mode && (this.readError || this.persisted !== undefined)) return
    this.save(this.state.items, mode)
  }

  /** 管理列表可省略 projectPath 查看全部项目。显式传入空路径仅返回全局项。 */
  list(filter?: { projectPath?: string; includePending?: boolean }): GlobalMemoryItem[] {
    const scoped = filter && 'projectPath' in filter
    const project = filter?.projectPath
    return this.state.items.filter((item) => {
      if (!filter?.includePending && item.status !== 'active') return false
      return !scoped || item.scope === 'global' || Boolean(project?.trim() && item.projectPath === project)
    }).map((item) => ({ ...item }))
  }

  record(input: MemoryInput): GlobalMemoryItem {
    const normalized = { ...input, content: input.content.trim() }
    const error = contentError(normalized.content)
    if (error) throw new Error(error)
    if (input.scope === 'project' && !input.projectPath?.trim()) throw new Error('请选择项目')
    const existing = this.state.items.find((item) => sameMemory(item, normalized))
    if (existing) {
      if (input.forceActive && existing.status === 'pending') return this.replace(existing, { status: 'active' })
      return { ...existing }
    }
    const item = newItem(normalized, this.state.mode)
    this.save([...this.state.items, item])
    return { ...item }
  }

  approve(id: string): boolean {
    const item = this.state.items.find((entry) => entry.id === id)
    if (!item) return false
    if (item.status === 'pending') this.replace(item, { status: 'active' })
    return true
  }

  update(id: string, content: string): boolean {
    const item = this.state.items.find((entry) => entry.id === id)
    if (!item) return false
    const normalized = content.trim()
    if (item.content === normalized) return true
    const error = contentError(normalized)
    if (error) throw new Error(error)
    const next = { ...item, content: normalized }
    if (this.state.items.some((entry) => sameMemory(entry, next))) throw new Error('这条记忆已存在')
    this.replace(item, { content: normalized })
    return true
  }

  remove(id: string): boolean {
    const index = this.state.items.findIndex((entry) => entry.id === id)
    const item = this.state.items[index]
    if (!item) return false
    this.save(this.state.items.filter((entry) => entry.id !== id))
    const timer = setTimeout(() => this.removed.delete(id), 30_000).unref()
    this.removed.set(id, { item, index, timer })
    return true
  }

  restore(id: string): boolean {
    const deleted = this.removed.get(id)
    if (!deleted || this.state.items.some((item) => item.id === id || sameMemory(item, deleted.item))) return false
    const items = [...this.state.items]
    items.splice(deleted.index, 0, deleted.item)
    this.save(items)
    clearTimeout(deleted.timer)
    this.removed.delete(id)
    return true
  }

  extractFromMessages(messages: readonly CanonicalMessage[], projectPath: string, sessionId: string): GlobalMemoryItem[] {
    if (this.state.mode === 'off' || this.readError) return []
    const added: GlobalMemoryItem[] = []
    for (const msg of messages) {
      if (msg.role !== 'user') continue
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      for (const input of memoryCandidates(text, projectPath, sessionId)) {
        const matches = (item: GlobalMemoryItem) => sameMemory(item, input)
        if (this.state.items.some(matches) || added.some(matches)) continue
        added.push(newItem(input, this.state.mode))
      }
    }
    if (added.length) this.save([...this.state.items, ...added])
    return added.map((item) => ({ ...item }))
  }

  renderForSystemPrompt(projectPath?: string, query = '', maxTokens = 480): string {
    if (this.state.mode === 'off' || !Number.isFinite(maxTokens) || maxTokens <= 0) return ''
    const terms = keywords(query)
    const ranked = this.list({ projectPath })
      .reverse()
      .filter((item) => !hasSensitiveValue(item.content) && !codeFence.test(item.content))
      .map((item) => {
        const content = item.content.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
        let relevance = 0
        if (terms.size) {
          for (const term of keywords(content)) if (terms.has(term)) relevance++
        }
        return { content, relevance, project: item.scope === 'project', updated: Date.parse(item.updatedAt) }
      })
      .sort((a, b) => b.relevance - a.relevance || Number(b.project) - Number(a.project) || b.updated - a.updated)

    const seen = new Set<string>()
    const start = '<global_memory>'
    let block = start
    const end = '\n</global_memory>'
    for (const { content, project } of ranked) {
      const key = memoryKey(content)
      if (!key || seen.has(key)) continue
      seen.add(key)
      const safe = content.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      const line = '\n- [' + (project ? '项目' : '全局') + '] ' + safe
      if (estimateTextTokens(block + line + end) <= maxTokens) block += line
    }
    return block === start ? '' : block + end
  }

  private replace(item: GlobalMemoryItem, patch: Partial<Pick<GlobalMemoryItem, 'content' | 'status'>>): GlobalMemoryItem {
    const updated = { ...item, ...patch, updatedAt: new Date().toISOString() }
    this.save(this.state.items.map((entry) => entry === item ? updated : entry))
    return { ...updated }
  }

  private save(items: GlobalMemoryItem[], mode = this.state.mode): void {
    if (this.readError) throw new Error(this.readError)
    const next: GlobalMemoryFile = { version: 1, mode, items }
    const serialized = JSON.stringify(next, null, 2) + '\n'
    const tmp = this.filePath + '.' + randomUUID() + '.tmp'
    mkdirSync(dirname(this.filePath), { recursive: true })
    try {
      writeFileSync(tmp, serialized, { mode: 0o600 })
      const current = existsSync(this.filePath) ? readFileSync(this.filePath, 'utf8') : undefined
      if (current !== this.persisted) throw new Error('记忆文件已更改，请重启应用')
      renameSync(tmp, this.filePath)
    } catch (error) {
      rmSync(tmp, { force: true })
      throw error
    }
    this.persisted = serialized
    this.state = next
  }
}
