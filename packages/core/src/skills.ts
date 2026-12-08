/**
 * 易拓·Work 轻量插件与 Skill 注册表引擎（零 Electron/DOM 依赖）
 *
 * 设计原则：
 * - 标准 SKILL.md（YAML frontmatter + Markdown 正文）驱动，支持外置目录与用户/工作区扩展；
 * - 双层按需加载（Progressive Disclosure）：常驻索引仅保存极简元信息，正文仅在当轮按需注入；
 * - 关键词触发引擎严格防误触：剥离代码块/URL，英文词边界校验，中文短语意图匹配；
 * - 内置工作台动作命令（/compact、/clear、/memory）与插件命令/Skill 统一参与 `/` 命令面板检索。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  estimateTextTokens,
  type SkillDescriptor,
  type SkillEntry,
  type SkillInvocationRef,
  type SkillKind,
  type SkillSource,
} from './types'

export interface ParsedSkillDocument {
  frontmatter: Record<string, string | string[]>
  body: string
}

export interface KeywordSkillMatch {
  skill: SkillDescriptor
  matchedKeyword: string
  score: number
}

export interface LoadSkillsOptions {
  builtinPluginsDir?: string
  userSkillsDir?: string
  workspaceSkillsDir?: string
  disabledIds?: readonly string[]
}

const MAX_SKILL_FILE_BYTES = 128 * 1024

/** 内置工作台原生动作命令（始终可用，无需注入模型上下文） */
export const BUILTIN_ACTION_COMMANDS: readonly SkillEntry[] = [
  {
    id: 'action:compact',
    command: 'compact',
    name: '压缩上下文',
    oneLiner: '整理早期对话并折叠归档，释放上下文预算',
    source: 'builtin-action',
    pluginName: '工作台',
    kind: 'action',
    triggers: [],
    aliases: ['压缩', '瘦身', '归档', 'yasuo'],
    enabled: true,
    estimatedTokens: 0,
    body: '',
  },
  {
    id: 'action:clear',
    command: 'clear',
    name: '新建会话',
    oneLiner: '在当前工作区开启一段全新空白会话',
    source: 'builtin-action',
    pluginName: '工作台',
    kind: 'action',
    triggers: [],
    aliases: ['清空', '新会话', '重置', 'new'],
    enabled: true,
    estimatedTokens: 0,
    body: '',
  },
  {
    id: 'action:memory',
    command: 'memory',
    name: '记忆面板',
    oneLiner: '打开当前工作记忆卡与跨会话全局记忆',
    source: 'builtin-action',
    pluginName: '工作台',
    kind: 'action',
    triggers: [],
    aliases: ['记忆', '工作记忆', 'jiyi'],
    enabled: true,
    estimatedTokens: 0,
    body: '',
  },
]

function unquoteYamlString(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'")
  }
  return s
}

function parseYamlInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim()
  if (!inner) return []
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (quote) {
      if (ch === '\\' && i + 1 < inner.length) {
        current += inner[i + 1]!
        i++
      } else if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ',') {
      const cleaned = unquoteYamlString(current)
      if (cleaned) out.push(cleaned)
      current = ''
      continue
    }
    current += ch
  }
  const last = unquoteYamlString(current)
  if (last) out.push(last)
  return out
}

/** 轻量零依赖解析 SKILL.md 的 YAML frontmatter 与正文 */
export function parseSkillMarkdown(raw: string): ParsedSkillDocument {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: {}, body: normalized.trim() }
  }
  const endIdx = normalized.indexOf('\n---\n', 4)
  if (endIdx === -1) {
    const endAtEof = normalized.endsWith('\n---') ? normalized.length - 4 : -1
    if (endAtEof === -1) return { frontmatter: {}, body: normalized.trim() }
    return { frontmatter: parseFrontmatterBlock(normalized.slice(4, endAtEof)), body: '' }
  }
  const fmRaw = normalized.slice(4, endIdx)
  const body = normalized.slice(endIdx + 5).trim()
  return {
    frontmatter: parseFrontmatterBlock(fmRaw),
    body,
  }
}

function parseFrontmatterBlock(block: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  const lines = block.split('\n')
  let activeListKey: string | null = null

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (!line.trim() || line.trim().startsWith('#')) continue

    const listMatch = line.match(/^\s*-\s+(.*)$/)
    if (listMatch && activeListKey) {
      const prev = result[activeListKey]
      const arr = Array.isArray(prev) ? prev : []
      const item = unquoteYamlString(listMatch[1] ?? '')
      if (item) arr.push(item)
      result[activeListKey] = arr
      continue
    }

    activeListKey = null
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (!kvMatch) continue
    const key = kvMatch[1]!
    const val = (kvMatch[2] ?? '').trim()
    if (!val) {
      result[key] = []
      activeListKey = key
    } else if (val.startsWith('[') && val.endsWith(']')) {
      result[key] = parseYamlInlineArray(val)
    } else {
      result[key] = unquoteYamlString(val)
    }
  }

  return result
}

function readStringField(fm: Record<string, string | string[]>, key: string): string {
  const v = fm[key]
  if (typeof v === 'string') return v.trim()
  if (Array.isArray(v)) return v.join(', ').trim()
  return ''
}

function readStringArrayField(fm: Record<string, string | string[]>, key: string): string[] {
  const v = fm[key]
  if (Array.isArray(v)) return v.map((s) => s.trim()).filter(Boolean)
  if (typeof v === 'string' && v.trim()) {
    return v
      .split(/[,，|]/)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return []
}

function sanitizeCommandSlug(raw: string): string {
  return raw
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function scanSkillDirectory(
  rootDir: string,
  defaults: {
    source: SkillSource
    pluginName: string
    defaultKind: SkillKind
    idPrefix: string
  },
): SkillEntry[] {
  if (!rootDir || !existsSync(rootDir)) return []
  let dirEntries: string[]
  try {
    dirEntries = readdirSync(rootDir)
  } catch {
    return []
  }

  const out: SkillEntry[] = []
  for (const name of dirEntries.sort()) {
    const dirPath = join(rootDir, name)
    let isDir = false
    try {
      isDir = statSync(dirPath).isDirectory()
    } catch {
      continue
    }
    if (!isDir) continue

    const skillFile = join(dirPath, 'SKILL.md')
    if (!existsSync(skillFile)) continue
    try {
      const st = statSync(skillFile)
      if (!st.isFile() || st.size <= 0 || st.size > MAX_SKILL_FILE_BYTES) continue
      const raw = readFileSync(skillFile, 'utf8')
      const { frontmatter, body } = parseSkillMarkdown(raw)
      if (!body) continue

      const rawCommand =
        readStringField(frontmatter, 'command') ||
        readStringField(frontmatter, 'name') ||
        name
      const command = sanitizeCommandSlug(rawCommand)
      if (!command) continue

      const title = readStringField(frontmatter, 'title') || readStringField(frontmatter, 'displayName') || command
      const oneLiner =
        readStringField(frontmatter, 'oneLiner') ||
        readStringField(frontmatter, 'description').slice(0, 48) ||
        `${title} 技能`
      const rawKind = readStringField(frontmatter, 'kind')
      const kind: SkillKind =
        rawKind === 'command' || rawKind === 'skill' || rawKind === 'action'
          ? rawKind
          : defaults.defaultKind
      const triggers = readStringArrayField(frontmatter, 'triggers')
      const aliases = readStringArrayField(frontmatter, 'aliases')
      const pluginName = readStringField(frontmatter, 'plugin') || defaults.pluginName
      const id = readStringField(frontmatter, 'id') || `${defaults.idPrefix}:${command}`

      out.push({
        id,
        command,
        name: title,
        oneLiner,
        source: defaults.source,
        pluginName,
        kind,
        triggers,
        aliases,
        enabled: true,
        filePath: skillFile,
        estimatedTokens: estimateTextTokens(body) + 24,
        body,
      })
    } catch {
      // 忽略损坏的单个 SKILL.md，不阻塞其余技能加载
    }
  }

  return out
}

/** 从外置插件目录、用户目录和工作区目录加载并合并完整技能清单 */
export function loadSkillCatalog(options: LoadSkillsOptions): SkillEntry[] {
  const disabledSet = new Set(options.disabledIds ?? [])
  const byCommand = new Map<string, SkillEntry>()

  const putAll = (entries: readonly SkillEntry[]): void => {
    for (const item of entries) {
      byCommand.set(item.command, {
        ...item,
        enabled: !disabledSet.has(item.id),
      })
    }
  }

  // 1. 内置 Pstack 插件精选命令
  if (options.builtinPluginsDir) {
    putAll(
      scanSkillDirectory(join(options.builtinPluginsDir, 'pstack', 'skills'), {
        source: 'pstack',
        pluginName: 'Pstack',
        defaultKind: 'command',
        idPrefix: 'pstack',
      }),
    )
    // 2. 内置热门 Skill
    putAll(
      scanSkillDirectory(join(options.builtinPluginsDir, 'builtin-skills'), {
        source: 'builtin-skill',
        pluginName: '热门 Skill',
        defaultKind: 'skill',
        idPrefix: 'skill',
      }),
    )
  }

  // 3. 工作台动作命令
  putAll(BUILTIN_ACTION_COMMANDS)

  // 4. 用户自定义全局技能（~/.yituo-work/skills）
  if (options.userSkillsDir) {
    putAll(
      scanSkillDirectory(options.userSkillsDir, {
        source: 'user',
        pluginName: '本地 Skill',
        defaultKind: 'skill',
        idPrefix: 'user',
      }),
    )
  }

  // 5. 当前工作区技能（<cwd>/.yituo/skills，优先级最高）
  if (options.workspaceSkillsDir) {
    putAll(
      scanSkillDirectory(options.workspaceSkillsDir, {
        source: 'workspace',
        pluginName: '工作区',
        defaultKind: 'skill',
        idPrefix: 'ws',
      }),
    )
  }

  const orderRank = (source: SkillSource): number => {
    if (source === 'pstack') return 0
    if (source === 'builtin-skill') return 1
    if (source === 'workspace') return 2
    if (source === 'user') return 3
    return 4
  }

  return [...byCommand.values()].sort((a, b) => {
    const r = orderRank(a.source) - orderRank(b.source)
    if (r !== 0) return r
    return a.command.localeCompare(b.command)
  })
}

/** 提取发给渲染层的轻量技能元数据（不含大段正文，节省 IPC 与内存） */
export function toSkillDescriptor(entry: SkillEntry): SkillDescriptor {
  return {
    id: entry.id,
    command: entry.command,
    name: entry.name,
    oneLiner: entry.oneLiner,
    source: entry.source,
    pluginName: entry.pluginName,
    kind: entry.kind,
    triggers: entry.triggers,
    aliases: entry.aliases,
    enabled: entry.enabled,
    filePath: entry.filePath,
    estimatedTokens: entry.estimatedTokens,
  }
}

/** 剥离代码块、行内代码与 URL，避免普通代码片段误触发关键词 Skill */
function stripNoiseForKeywordMatch(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchSingleTrigger(cleanedText: string, lowerText: string, rawTrigger: string): boolean {
  const trigger = rawTrigger.trim()
  if (!trigger) return false

  const isPureAscii = /^[A-Za-z0-9 _-]+$/.test(trigger)
  if (isPureAscii) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(trigger)}(?![A-Za-z0-9_])`, 'i')
    return pattern.test(cleanedText)
  }

  // 含中文或中英混合短语（如 "修bug" / "review一下"）：忽略大小写并做边界防截断
  const lowerTrigger = trigger.toLowerCase()
  const idx = lowerText.indexOf(lowerTrigger)
  if (idx === -1) return false

  // 若触发词以 ASCII 字母开头，要求前面不能紧贴另一个 ASCII 字母（防止 "overview" 误匹配 "review"）
  if (/^[a-z0-9]/i.test(lowerTrigger) && idx > 0 && /[a-z0-9_]/i.test(lowerText[idx - 1]!)) {
    return false
  }
  const endIdx = idx + lowerTrigger.length
  if (/[a-z0-9]$/i.test(lowerTrigger) && endIdx < lowerText.length && /[a-z0-9_]/i.test(lowerText[endIdx]!)) {
    return false
  }
  return true
}

/**
 * 基于用户输入文本自动匹配命中的热门 Skill（高精准、低误触）
 * - 仅匹配 kind === 'skill' 且 enabled === true 且声明了 triggers 的技能；
 * - 最多返回 maxMatches 条（默认 2 条），按触发词长度（越具体越优先）排序。
 */
export function matchSkillsByKeywords(
  text: string,
  skills: readonly SkillDescriptor[],
  options?: { excludeIds?: ReadonlySet<string>; maxMatches?: number },
): KeywordSkillMatch[] {
  const trimmed = text.trim()
  if (!trimmed || trimmed.startsWith('/')) return []

  const cleaned = stripNoiseForKeywordMatch(trimmed)
  if (!cleaned.trim()) return []
  const lower = cleaned.toLowerCase()

  const matches: KeywordSkillMatch[] = []
  for (const skill of skills) {
    if (!skill.enabled || skill.kind !== 'skill' || skill.triggers.length === 0) continue
    if (options?.excludeIds?.has(skill.id)) continue

    let bestTrigger: string | null = null
    let bestScore = 0
    for (const trigger of skill.triggers) {
      if (matchSingleTrigger(cleaned, lower, trigger)) {
        const score = trigger.length
        if (score > bestScore) {
          bestScore = score
          bestTrigger = trigger
        }
      }
    }
    if (bestTrigger) {
      matches.push({ skill, matchedKeyword: bestTrigger, score: bestScore })
    }
  }

  matches.sort((a, b) => b.score - a.score || a.skill.command.localeCompare(b.skill.command))
  return matches.slice(0, options?.maxMatches ?? 2)
}

/** 在 `/` 命令面板中按命令名、中文名、一行解释、别名与触发词模糊过滤 */
export function searchSlashItems(
  query: string,
  items: readonly SkillDescriptor[],
): SkillDescriptor[] {
  const enabledItems = items.filter((item) => item.enabled)
  const q = query.trim().replace(/^\/+/, '').toLowerCase()
  if (!q) return enabledItems

  const scored: Array<{ item: SkillDescriptor; rank: number }> = []
  for (const item of enabledItems) {
    const cmd = item.command.toLowerCase()
    const name = item.name.toLowerCase()
    const desc = item.oneLiner.toLowerCase()
    const plugin = item.pluginName.toLowerCase()
    const aliases = item.aliases.map((a) => a.toLowerCase())
    const triggers = item.triggers.map((t) => t.toLowerCase())

    let rank = 99
    if (cmd === q) rank = 0
    else if (cmd.startsWith(q)) rank = 1
    else if (name.startsWith(q) || aliases.some((a) => a.startsWith(q))) rank = 2
    else if (cmd.includes(q)) rank = 3
    else if (name.includes(q) || triggers.some((t) => t.includes(q)) || aliases.some((a) => a.includes(q))) rank = 4
    else if (desc.includes(q) || plugin.includes(q)) rank = 5

    if (rank < 99) {
      scored.push({ item, rank })
    }
  }

  scored.sort((a, b) => a.rank - b.rank || a.item.command.localeCompare(b.item.command))
  return scored.map((s) => s.item)
}

/** 解析用户输入开头手打的 `/command 剩余正文`（当用户未点面板直接回车发送时也能准确生效） */
export function parseLeadingSlashCommand(
  text: string,
  items: readonly SkillDescriptor[],
): { matched: SkillDescriptor; restText: string } | null {
  const m = text.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/)
  if (!m) return null
  const slug = m[1]!.toLowerCase()
  const found = items.find((i) => i.enabled && i.command.toLowerCase() === slug)
  if (!found) return null
  return {
    matched: found,
    restText: (m[2] ?? '').trim(),
  }
}

/** 将本轮按需激活的命令/Skill 渲染为临时上下文块（仅当轮注入，绝不污染全局系统提示词） */
export function renderInvokedSkillsContext(entries: readonly SkillEntry[]): string {
  const usable = entries.filter((e) => e.body.trim().length > 0)
  if (usable.length === 0) return ''

  const blocks = usable.map((entry) => {
    const header = `<skill id="${entry.id}" command="/${entry.command}" name="${entry.name}" source="${entry.pluginName}">`
    return `${header}\n${entry.body.trim()}\n</skill>`
  })

  return [
    '<active_skills>',
    '本轮用户已显式启用以下工作流/技能规范，请严格按其步骤与输出要求执行：',
    '',
    blocks.join('\n\n'),
    '</active_skills>',
  ].join('\n')
}

export function estimateInvokedSkillsTokens(entries: readonly Pick<SkillDescriptor, 'estimatedTokens'>[]): number {
  if (entries.length === 0) return 0
  return entries.reduce((sum, e) => sum + Math.max(0, e.estimatedTokens), 0) + 32
}

export function toSkillInvocationRef(
  skill: SkillDescriptor,
  triggerMode: SkillInvocationRef['triggerMode'],
  matchedKeyword?: string,
): SkillInvocationRef {
  return {
    id: skill.id,
    command: skill.command,
    name: skill.name,
    source: skill.source,
    triggerMode,
    ...(matchedKeyword ? { matchedKeyword } : {}),
    estimatedTokens: skill.estimatedTokens,
  }
}
