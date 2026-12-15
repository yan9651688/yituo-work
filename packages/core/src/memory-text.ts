import type { WorkingMemory } from './types'

export function hasSensitiveValue(content: string): boolean {
  return /(?:api[-_ ]?key|token|secret|password|passwd|authorization|cookie|密码|密钥|口令|令牌|验证码)["']?\s*(?:[:：=]|是(?!否)|是否\s*(?:为|是|[:：=])|为|\bis\b)\s*\S/i.test(content)
    || /\b(?:bearer\s+[\w.-]{6,}|sk-[\w-]{10,}|gh[pousr]_\w{12,})|-----BEGIN [\w ]*PRIVATE KEY-----/i.test(content)
}

export function memoryKey(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ')
}

export function editTaskMemory(
  current: WorkingMemory,
  input: Pick<WorkingMemory, 'goal' | 'nextStep'>,
): WorkingMemory {
  const goal = typeof input?.goal === 'string' ? input.goal.trim() : ''
  const nextStep = input?.nextStep ?? current.nextStep ?? ''
  if (!goal || goal.length > 500) throw new Error('目标需在 500 字以内')
  if (typeof nextStep !== 'string' || nextStep.trim().length > 500) throw new Error('下一步需在 500 字以内')
  return { ...current, goal, nextStep: nextStep.trim(), updatedAt: new Date().toISOString() }
}

export function buildTaskHandoff(memory: WorkingMemory): { text: string; omitted: number } {
  const lines: string[] = []
  let omitted = Math.max(0, memory.decisions.length - 6) + Math.max(0, memory.openQuestions.length - 4)
  function include(value: string | undefined, label = '') {
    const text = value?.trim()
    if (!text) return
    if (hasSensitiveValue(text) || /(?:\x60{3}|~{3})/.test(text)) {
      omitted++
      return
    }
    lines.push(label + text)
  }
  include(memory.goal)
  for (const decision of memory.decisions.slice(-6)) {
    include(decision.replace(/^(?:已决定|决定|Decision)[:：]\s*/i, ''), '已决定 ')
  }
  for (const file of memory.modifiedFiles) {
    if (/^(?:[A-Za-z]:|[\\/~])|(?:^|[\\/])\.\.(?:[\\/]|$)|[\r\n]/.test(file)) omitted++
    else include(file, '已改文件 ')
  }
  for (const question of memory.openQuestions.slice(-4)) {
    if (/^(?:read|write|edit|bash) 失败/.test(question)) omitted++
    else include(question.replace(/^(?:待确认|未解|TODO|Open question)[:：]\s*/i, ''), '待解决 ')
  }
  include(memory.nextStep, '下一步 ')
  return { text: lines.join('\n'), omitted }
}
