import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { SESSION_FORMAT_VERSION, SessionStore } from '@yituo-work/core'
import type { ProjectInfo, ThreadSummary } from '../shared/types'

export interface RecoveredIndex {
  projects: ProjectInfo[]
  threads: ThreadSummary[]
  skipped: number
}

export function recoverSessionIndex(home: string): RecoveredIndex {
  const directory = join(home, 'sessions')
  const result: RecoveredIndex = { projects: [], threads: [], skipped: 0 }
  if (!existsSync(directory)) return result
  if (!lstatSync(directory).isDirectory()) return { ...result, skipped: 1 }
  const projects = new Map<string, ProjectInfo>()
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (!file.isFile() || !/^th_[a-zA-Z0-9_-]{1,60}\.jsonl$/.test(file.name)) continue
    const sessionPath = join(directory, file.name)
    try {
      const session = SessionStore.open(sessionPath)
      const { cwd, id, title, timestamp, version } = session.header
      if (!isAbsolute(cwd) || id + '.jsonl' !== file.name || !Number.isInteger(version) ||
        version < 1 || version > SESSION_FORMAT_VERSION) {
        result.skipped++
        continue
      }
      const turns = session.getPathToLeaf().flatMap(e =>
        e.type === 'message' && e.message.role === 'user' && e.message.intent !== 'steer' ? [e.message] : [])
      if (!turns.length) continue
      const first = turns[0]!.content
      const text = typeof first === 'string' ? first : first.find(b => b.type === 'text')?.text
      const display = text?.trim().replace(/\s+/g, ' ').slice(0, 32) || title || '附件会话'
      const updatedAt = statSync(sessionPath).mtime.toISOString()
      const project = projects.get(cwd) ?? {
        id: 'proj_' + randomUUID().slice(0, 8), path: cwd, name: basename(cwd) || cwd, createdAt: timestamp,
      }
      projects.set(cwd, project)
      result.threads.push({
        id, title: display, projectId: project.id, sessionPath, updatedAt, messageCount: turns.length, archivedAt: updatedAt,
      })
    } catch {
      result.skipped++
    }
  }
  result.projects = [...projects.values()]
  return result
}
