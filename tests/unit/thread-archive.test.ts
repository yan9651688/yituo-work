import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppStateStore, trashArchivedThread } from '../../src/main/state'
import type { ThreadSummary } from '../../src/shared/types'

describe('会话归档', () => {
  let home: string
  let state: AppStateStore
  let thread: ThreadSummary

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'thread-archive-'))
    mkdirSync(join(home, 'sessions'))
    state = new AppStateStore(home)
    thread = {
      id: 'th_a', title: '核对金额', projectId: 'first', messageCount: 3,
      sessionPath: join(home, 'sessions/th_a.jsonl'), updatedAt: '2026-10-01',
      selection: { modelId: 'version-a', tokenId: 'chosen', thinkingLevel: 'low', routingMode: 'manual' },
    }
    state.upsertThread(thread)
    writeFileSync(thread.sessionPath, '原始记录')
    state.setActiveThread(thread.id)
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('索引写入失败时不能先更改权限、记忆开关、选中项或会话概要', () => {
    state.updateSettings({ globalMemoryMode: 'off' })
    const before = readFileSync(join(home, 'workbench-state.json'), 'utf8')
    mkdirSync(join(home, 'workbench-state.json.tmp'))
    expect(() => state.updateSettings({ approvalMode: 'auto-all', globalMemoryMode: 'auto' })).toThrow()
    expect(state.settings.approvalMode).toBe('ask-write-and-bash')
    expect(state.settings.globalMemoryMode).toBe('off')
    expect(() => state.upsertThread({ ...thread, title: '未保存' })).toThrow()
    expect(state.threads[0]?.title).toBe('核对金额')
    expect(() => state.upsertThread({ ...thread, id: 'th_new' })).toThrow()
    expect(state.threads).toHaveLength(1)
    expect(() => state.setActiveThread('th_new')).toThrow()
    expect(state.activeThreadId).toBe(thread.id)
    expect(() => state.upsertProject({ id: 'extra', name: '临时', path: home, createdAt: '2026-01-01' })).toThrow()
    expect(state.projects).toHaveLength(0)
    expect(readFileSync(join(home, 'workbench-state.json'), 'utf8')).toBe(before)
  })

  it.each(['{broken', '{"version":1,"threads":[null],"projects":[]}', '{"version":2}'])(
    '索引不可读时保留异常文件并且默认暂停记忆 %s', damaged => {
      writeFileSync(join(home, 'workbench-state.json'), damaged)
      const reopened = new AppStateStore(home)
      expect(reopened.settings.globalMemoryMode).toBe('off')
      expect(reopened.settings.approvalMode).toBe('ask-write-and-bash')
      expect(reopened.threads).toHaveLength(0)
      reopened.upsertThread(thread)
      const preserved = readdirSync(home).find(f => f.startsWith('workbench-state.damaged-'))
      expect(preserved).toBeDefined()
      expect(readFileSync(join(home, preserved!), 'utf8')).toBe(damaged)
    })

  it('归档活跃会话，优先切到同项目，重启后可恢复原有选择与文件', () => {
    state.upsertThread({ ...thread, id: 'th_b', updatedAt: '2026-10-02' })
    state.upsertThread({ ...thread, id: 'th_c', updatedAt: '2026-10-03', projectId: 'other' })
    state.setThreadArchived(thread.id, true)
    state.setThreadArchived(thread.id, true)
    expect(state.activeThreadId).toBe('th_b')
    expect(state.threads.map(t => t.id)).toEqual(['th_c', 'th_b'])
    const reopened = new AppStateStore(home)
    expect(reopened.archivedThreads).toHaveLength(1)
    reopened.setThreadArchived(thread.id, false)
    expect(reopened.activeThreadId).toBe(thread.id)
    expect(reopened.threads.find(t => t.id === thread.id)).toEqual(thread)
    expect(reopened.archivedThreads).toHaveLength(0)
    expect(readFileSync(thread.sessionPath, 'utf8')).toBe('原始记录')
  })

  it('系统废纸篓不可用时，归档、附件、工具日志与会话文件全部保留', async () => {
    state.setThreadArchived(thread.id, true)
    const archived = state.archivedThreads[0]!
    const paths = ['attachments', 'artifacts'].map(kind => join(home, kind, thread.id))
    for (const path of paths) {
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, 'index'), path)
    }
    await expect(trashArchivedThread(home, archived, async () => { throw new Error('unavailable') })).rejects.toThrow()
    expect(readFileSync(thread.sessionPath, 'utf8')).toBe('原始记录')
    expect(paths.map(path => readFileSync(join(path, 'index'), 'utf8'))).toEqual(paths)
    expect(new AppStateStore(home).archivedThreads).toHaveLength(1)
    let moved = false
    await trashArchivedThread(home, archived, async path => {
      expect(readFileSync(join(path, 'th_a.jsonl'), 'utf8')).toBe('原始记录')
      expect(readFileSync(join(path, 'attachments/index'), 'utf8')).toBe(paths[0])
      expect(readFileSync(join(path, 'artifacts/index'), 'utf8')).toBe(paths[1])
      moved = true
    })
    expect(moved).toBe(true)
    state.deleteThread(thread.id)
    expect(new AppStateStore(home).archivedThreads).toHaveLength(0)
  })

  it('不接受活跃会话或不属于此会话的目录', async () => {
    const forbidden = async () => { throw new Error('不应调用') }
    await expect(trashArchivedThread(home, thread, forbidden)).rejects.toThrow('归档')
    await expect(trashArchivedThread(home, { ...thread, archivedAt: '2026-10-01', id: 'th_b' }, forbidden)).rejects.toThrow('路径')
    expect(readFileSync(thread.sessionPath, 'utf8')).toBe('原始记录')
  })
})
