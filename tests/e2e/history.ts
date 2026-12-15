import { expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { AppStateStore } from '../../src/main/state'
import { SessionStore } from '../../packages/core/src/session'
import { createEmptyWorkingMemory } from '../../packages/core/src/memory'
import { emptyUsage } from '../../packages/core/src/types'

export const historyId = 'th_history'
export const historyGoal = '保持导出列名不变，复核结算金额'

export function seedHistory(home: string, workspace: string, startEmpty = false) {
  mkdirSync(workspace, { recursive: true })
  const db = new AppStateStore(home)
  const time = new Date().toISOString()
  const projectId = 'proj_history'
  const title = '结算复核'
  const file = join(home, 'sessions', historyId + '.jsonl')
  db.upsertProject({ id: projectId, name: 'workspace', path: workspace, createdAt: time })
  db.upsertThread({
    id: historyId, projectId, title, sessionPath: file, messageCount: 106, updatedAt: time,
    selection: { modelId: 'deepseek-v4.1', tokenId: 'primary', thinkingLevel: 'high', routingMode: 'manual' },
  })
  db.setActiveThread(historyId)
  if (startEmpty) {
    db.upsertThread({
      id: 'th_blank', projectId, title: '新会话', sessionPath: join(home, 'sessions', 'th_blank.jsonl'),
      messageCount: 0, updatedAt: time,
    })
    db.setThreadArchived(historyId, true)
  }
  const session = SessionStore.create(file, workspace, { id: historyId, title })
  const models = [
    { vendor: 'codex', protocol: 'openai-responses', model: 'gpt-5.4' },
    { vendor: 'claude', protocol: 'anthropic-messages', model: 'claude-sonnet-4-6' },
    { vendor: 'deepseek', protocol: 'deepseek-chat', model: 'deepseek-v4.1' },
  ] as const
  const path = 'src/large-service.ts'
  const patch = ['--- a/' + path, '+++ b/' + path, '@@ -1,150 +1,150 @@']
  for (let i = 1; i <= 150; i++) {
    patch.push('-const amount' + i + ' = floor(row' + i + ')', '+const amount' + i + ' = round(row' + i + ')')
  }
  expect(patch.length - 3).toBe(300)
  for (let i = 1; i <= 52; i++) {
    const timestamp = Date.now() - (53 - i) * 5000
    const model = models[Math.min(2, Math.floor((i - 1) / 18))]!
    if (i % 18 === 1) session.appendModelChange(model.vendor, model.model, 'primary', '默认')
    session.appendMessage({
      role: 'user', timestamp, content: '核对第 ' + i + ' 批结算单，检查金额取整与汇总。',
    })
    const assistant = {
      role: 'assistant' as const, ...model, tokenId: 'primary', tokenLabel: '默认',
      usage: { ...emptyUsage(), inputTokens: 420, outputTokens: 90, cacheReadTokens: 280, totalTokens: 790 },
    }
    if (i === 52) {
      session.appendMessage({
        ...assistant, timestamp: timestamp + 100, stopReason: 'toolUse',
        content: [{ type: 'toolCall', name: 'edit', id: 'last_edit', arguments: { path, oldText: 'floor', newText: 'round' } }],
      })
      session.appendMessage({
        role: 'toolResult', toolCallId: 'last_edit', toolName: 'edit', isError: false, timestamp: timestamp + 400,
        details: { path, firstChangedLine: 1, patch: patch.join('\n'), changed: true },
        content: [{ type: 'text', text: '已修改 ' + path + '，150 处替换。' }],
      })
    }
    session.appendMessage({
      ...assistant, timestamp: timestamp + 800, stopReason: 'stop',
      content: [{ type: 'text', text: '第 ' + i + ' 批已核对，按四舍五入计算。' }],
    })
  }
  session.appendWorkingMemory({ ...createEmptyWorkingMemory(historyGoal), modifiedFiles: [path] })
}
