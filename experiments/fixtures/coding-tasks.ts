/**
 * 5 个自带真实可运行单元测试（node:test）的隔离 TypeScript 编码任务夹具生成器。
 * 每次实验复制到独立临时工作区，由 AgentEngine 使用 read / edit / bash 真实修改并跑单测验收。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface CodingTaskFixture {
  id: string
  title: string
  /** 3 棒强制跨厂商接力顺序（全部覆盖 Codex / Claude / DeepSeek） */
  relayVendors: ['codex' | 'claude' | 'deepseek', 'codex' | 'claude' | 'deepseek', 'codex' | 'claude' | 'deepseek']
  targetFile: string
  testCommand: string
  prompt: string
  /** 关键设计约束（用于检验跨模型切换后是否遗忘决策或返工） */
  keyDecision: string
  files: Record<string, string>
  /** 供离线仿真模型（仅在读取到真实上下文时）使用的预期精确补丁 */
  expectedFix: {
    oldText: string
    newText: string
  }
}

export const FIVE_CODING_TASKS: CodingTaskFixture[] = [
  {
    id: 'task-01-retry-backoff',
    title: '重试退避状态机（429 Retry-After 优先与上限边界）',
    relayVendors: ['codex', 'claude', 'deepseek'],
    targetFile: 'src/retry.ts',
    testCommand: 'bun test tests/retry.test.ts',
    prompt:
      '修复 src/retry.ts 中的退避计算 Bug：1）当 attempt >= maxRetries 时必须停止重试；2）若收到 HTTP 429 且存在正数 retryAfterSec，必须优先采用 retryAfterSec * 1000（上限 60000ms），不得被指数退避覆盖。完成后运行 bun test tests/retry.test.ts 确保全绿。',
    keyDecision: '决定：attempt >= maxRetries 返回 null；429 优先用 Math.min(60000, retryAfterSec * 1000)。',
    files: {
      'src/retry.ts': `export interface RetryInput {
  attempt: number
  maxRetries: number
  httpStatus: number
  retryAfterSec?: number
  baseDelayMs?: number
}

export function nextRetryDelayMs(input: RetryInput): number | null {
  const base = input.baseDelayMs ?? 1000
  // BUG 1: off-by-one 允许了多一次重试
  if (input.attempt > input.maxRetries) return null
  // BUG 2: 未优先处理 429 Retry-After
  return Math.min(30_000, base * 2 ** input.attempt)
}
`,
      'tests/retry.test.ts': `import { describe, expect, test } from 'bun:test'
import { nextRetryDelayMs } from '../src/retry'

describe('nextRetryDelayMs', () => {
  test('达到最大重试次数时返回 null', () => {
    expect(nextRetryDelayMs({ attempt: 3, maxRetries: 3, httpStatus: 503 })).toBeNull()
    expect(nextRetryDelayMs({ attempt: 2, maxRetries: 3, httpStatus: 503 })).toBe(4000)
  })

  test('HTTP 429 优先尊重 Retry-After 且上限 60000ms', () => {
    expect(nextRetryDelayMs({ attempt: 0, maxRetries: 3, httpStatus: 429, retryAfterSec: 12 })).toBe(12_000)
    expect(nextRetryDelayMs({ attempt: 0, maxRetries: 3, httpStatus: 429, retryAfterSec: 120 })).toBe(60_000)
  })
})
`,
    },
    expectedFix: {
      oldText: `  // BUG 1: off-by-one 允许了多一次重试
  if (input.attempt > input.maxRetries) return null
  // BUG 2: 未优先处理 429 Retry-After
  return Math.min(30_000, base * 2 ** input.attempt)`,
      newText: `  if (input.attempt >= input.maxRetries) return null
  if (input.httpStatus === 429 && input.retryAfterSec && input.retryAfterSec > 0) {
    return Math.min(60_000, Math.round(input.retryAfterSec * 1000))
  }
  return Math.min(30_000, base * 2 ** input.attempt)`,
    },
  },
  {
    id: 'task-02-sse-frame',
    title: 'SSE 流式帧解析器（CRLF 与多行 data 拼接）',
    relayVendors: ['claude', 'deepseek', 'codex'],
    targetFile: 'src/sse-frame.ts',
    testCommand: 'bun test tests/sse-frame.test.ts',
    prompt:
      '修复 src/sse-frame.ts：正确解析 CRLF 换行并将同一事件内的多行 data: 用换行符 \\n 拼接，同时忽略冒号开头的注释心跳行。运行 bun test tests/sse-frame.test.ts 验证通过。',
    keyDecision: '决定：按 /\\r?\\n/ 拆行，忽略 : 注释行，同一事件多行 data 用 \\n 合并。',
    files: {
      'src/sse-frame.ts': `export interface Frame {
  event: string
  data: string
}

export function parseFrames(raw: string): Frame[] {
  const frames: Frame[] = []
  let event = 'message'
  let data = ''
  // BUG: 未正确处理 CRLF 与多行 data 拼接，也未忽略注释行
  for (const line of raw.split('\\n')) {
    if (line === '') {
      if (data) frames.push({ event, data })
      event = 'message'
      data = ''
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      data = line.slice(5).trim()
    }
  }
  if (data) frames.push({ event, data })
  return frames
}
`,
      'tests/sse-frame.test.ts': `import { describe, expect, test } from 'bun:test'
import { parseFrames } from '../src/sse-frame'

describe('parseFrames', () => {
  test('支持 CRLF、注释心跳和多行 data 拼接', () => {
    const input = ': heartbeat\\r\\nevent: delta\\r\\ndata: line1\\r\\ndata: line2\\r\\n\\r\\ndata: done\\r\\n\\r\\n'
    expect(parseFrames(input)).toEqual([
      { event: 'delta', data: 'line1\\nline2' },
      { event: 'message', data: 'done' },
    ])
  })
})
`,
    },
    expectedFix: {
      oldText: `  let event = 'message'
  let data = ''
  // BUG: 未正确处理 CRLF 与多行 data 拼接，也未忽略注释行
  for (const line of raw.split('\\n')) {
    if (line === '') {
      if (data) frames.push({ event, data })
      event = 'message'
      data = ''
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      data = line.slice(5).trim()
    }
  }
  if (data) frames.push({ event, data })`,
      newText: `  let event = 'message'
  let lines: string[] = []
  for (const line of raw.split(/\\r?\\n/)) {
    if (line === '') {
      if (lines.length > 0) frames.push({ event, data: lines.join('\\n') })
      event = 'message'
      lines = []
    } else if (line.startsWith(':')) {
      continue
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      const val = line.slice(5)
      lines.push(val.startsWith(' ') ? val.slice(1) : val)
    }
  }
  if (lines.length > 0) frames.push({ event, data: lines.join('\\n') })`,
    },
  },
  {
    id: 'task-03-token-router',
    title: '多令牌分组模型路由器（优先组选取与失效摘除）',
    relayVendors: ['deepseek', 'codex', 'claude'],
    targetFile: 'src/token-router.ts',
    testCommand: 'bun test tests/token-router.test.ts',
    prompt:
      '修复 src/token-router.ts：当多个令牌都包含目标模型时，必须跳过 disabled=true 的令牌，并优先选择 preferredGroup 匹配的令牌；若无首选组匹配再回退到首个可用令牌。运行 bun test tests/token-router.test.ts 全绿。',
    keyDecision: '决定：先过滤 !t.disabled && t.models.includes(modelId)，再优先匹配 preferredGroup。',
    files: {
      'src/token-router.ts': `export interface PoolToken {
  id: string
  group: string
  disabled?: boolean
  models: string[]
}

export function selectTokenForModel(
  tokens: PoolToken[],
  modelId: string,
  preferredGroup?: string,
): PoolToken | null {
  // BUG: 未过滤 disabled，也忽略了 preferredGroup 优先级
  return tokens.find((t) => t.models.includes(modelId)) ?? null
}
`,
      'tests/token-router.test.ts': `import { describe, expect, test } from 'bun:test'
import { selectTokenForModel } from '../src/token-router'

describe('selectTokenForModel', () => {
  const pool = [
    { id: 't1', group: 'default', disabled: true, models: ['deepseek-v4.1'] },
    { id: 't2', group: 'default', models: ['deepseek-v4.1', 'gpt-5.4'] },
    { id: 't3', group: 'deepseek-cn', models: ['deepseek-v4.1'] },
  ]

  test('跳过停用令牌并优先匹配首选分组', () => {
    expect(selectTokenForModel(pool, 'deepseek-v4.1', 'deepseek-cn')?.id).toBe('t3')
    expect(selectTokenForModel(pool, 'deepseek-v4.1')?.id).toBe('t2')
    expect(selectTokenForModel(pool, 'unknown-model')).toBeNull()
  })
})
`,
    },
    expectedFix: {
      oldText: `  // BUG: 未过滤 disabled，也忽略了 preferredGroup 优先级
  return tokens.find((t) => t.models.includes(modelId)) ?? null`,
      newText: `  const candidates = tokens.filter((t) => !t.disabled && t.models.includes(modelId))
  if (candidates.length === 0) return null
  if (preferredGroup) {
    const preferred = candidates.find((t) => t.group === preferredGroup)
    if (preferred) return preferred
  }
  return candidates[0]!`,
    },
  },
  {
    id: 'task-04-path-guard',
    title: '工作区路径逃逸拦截器（前缀碰撞漏洞修复）',
    relayVendors: ['codex', 'deepseek', 'claude'],
    targetFile: 'src/path-guard.ts',
    testCommand: 'bun test tests/path-guard.test.ts',
    prompt:
      '修复 src/path-guard.ts 的安全漏洞：startsWith 前缀判断会把 /work/app-evil/secret 误判为在 /work/app 工作区内。请改用 node:path 的 resolve + relative 准确判定。运行 bun test tests/path-guard.test.ts 通过。',
    keyDecision: '决定：使用 relative(resolve(root), resolve(root, target))，禁止 .. 开头或绝对路径。',
    files: {
      'src/path-guard.ts': `import { resolve } from 'node:path'

export function isInsideWorkspace(workspaceRoot: string, targetPath: string): boolean {
  const root = resolve(workspaceRoot)
  const target = resolve(root, targetPath)
  // BUG: 字符串前缀匹配会被 /work/app-evil 绕过
  return target.startsWith(root)
}
`,
      'tests/path-guard.test.ts': `import { describe, expect, test } from 'bun:test'
import { isInsideWorkspace } from '../src/path-guard'

describe('isInsideWorkspace', () => {
  test('允许工作区内文件并拦截同前缀兄弟目录与父路径穿越', () => {
    expect(isInsideWorkspace('/work/app', 'src/index.ts')).toBe(true)
    expect(isInsideWorkspace('/work/app', '/work/app')).toBe(true)
    expect(isInsideWorkspace('/work/app', '/work/app-evil/secret.txt')).toBe(false)
    expect(isInsideWorkspace('/work/app', '../app-evil/secret.txt')).toBe(false)
  })
})
`,
    },
    expectedFix: {
      oldText: `import { resolve } from 'node:path'

export function isInsideWorkspace(workspaceRoot: string, targetPath: string): boolean {
  const root = resolve(workspaceRoot)
  const target = resolve(root, targetPath)
  // BUG: 字符串前缀匹配会被 /work/app-evil 绕过
  return target.startsWith(root)
}`,
      newText: `import { isAbsolute, relative, resolve } from 'node:path'

export function isInsideWorkspace(workspaceRoot: string, targetPath: string): boolean {
  const root = resolve(workspaceRoot)
  const target = resolve(root, targetPath)
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}`,
    },
  },
  {
    id: 'task-05-diff-stats',
    title: 'Unified Diff 变更统计器（排除 +++ / --- 文件头误计数）',
    relayVendors: ['claude', 'codex', 'deepseek'],
    targetFile: 'src/diff-stats.ts',
    testCommand: 'bun test tests/diff-stats.test.ts',
    prompt:
      '修复 src/diff-stats.ts：统计 unified patch 新增/删除行数时，必须排除 +++ / --- 文件头行，并提取第一个 @@ -a,b +c,d @@ 的目标起始行号 c。运行 bun test tests/diff-stats.test.ts 全绿。',
    keyDecision: '决定：排除 +++ / --- 行后再统计 +/-；从首个 @@ hunk 解析 +start 行号。',
    files: {
      'src/diff-stats.ts': `export interface PatchSummary {
  additions: number
  deletions: number
  firstTargetLine: number | null
}

export function summarizePatch(patch: string): PatchSummary {
  let additions = 0
  let deletions = 0
  let firstTargetLine: number | null = null
  for (const line of patch.split(/\\r?\\n/)) {
    // BUG: 误把 +++ / --- 文件头计入，且未解析 @@ 的目标起始行号
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions, firstTargetLine }
}
`,
      'tests/diff-stats.test.ts': `import { describe, expect, test } from 'bun:test'
import { summarizePatch } from '../src/diff-stats'

describe('summarizePatch', () => {
  test('准确统计增删行并解析首个 hunk 目标行号', () => {
    const patch = [
      '--- a/demo.ts',
      '+++ b/demo.ts',
      '@@ -10,3 +12,4 @@',
      ' const a = 1',
      '-const b = 2',
      '+const b = 3',
      '+const c = 4',
    ].join('\\n')
    expect(summarizePatch(patch)).toEqual({
      additions: 2,
      deletions: 1,
      firstTargetLine: 12,
    })
  })
})
`,
    },
    expectedFix: {
      oldText: `    // BUG: 误把 +++ / --- 文件头计入，且未解析 @@ 的目标起始行号
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++`,
      newText: `    if (line.startsWith('@@')) {
      if (firstTargetLine === null) {
        const m = /\\+(\\d+)/.exec(line)
        if (m) firstTargetLine = Number(m[1])
      }
      continue
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++`,
    },
  },
]

/** 将单个编码任务夹具物化到独立隔离工作目录 */
export function materializeTaskFixture(rootDir: string, task: CodingTaskFixture): string {
  const taskDir = join(rootDir, task.id)
  for (const [relPath, content] of Object.entries(task.files)) {
    const full = join(taskDir, relPath)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  return taskDir
}
