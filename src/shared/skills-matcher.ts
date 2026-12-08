/**
 * 渲染层安全（零 Node 依赖）的命令面板搜索与 Skill 关键词匹配引擎
 * 供 Composer 与前端单测直接使用。
 */

import type { SkillDescriptor, SkillInvocationRef } from './types'

export interface KeywordSkillMatch {
  skill: SkillDescriptor
  matchedKeyword: string
  score: number
}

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

  const lowerTrigger = trigger.toLowerCase()
  const idx = lowerText.indexOf(lowerTrigger)
  if (idx === -1) return false

  if (/^[a-z0-9]/i.test(lowerTrigger) && idx > 0 && /[a-z0-9_]/i.test(lowerText[idx - 1]!)) {
    return false
  }
  const endIdx = idx + lowerTrigger.length
  if (/[a-z0-9]$/i.test(lowerTrigger) && endIdx < lowerText.length && /[a-z0-9_]/i.test(lowerText[endIdx]!)) {
    return false
  }
  return true
}

/** 实时匹配用户输入命中的热门 Skill（高召回、防日常闲聊误触） */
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

/** `/` 命令面板模糊搜索与排序 */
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

/** 检测用户直接输入 `/cmd ...` 未经弹层点击即回车发送 */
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
