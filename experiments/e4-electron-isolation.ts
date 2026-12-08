/**
 * 实验 E4 运行器：打包并拉起真实 Electron 43 运行主进程 vs utilityProcess 隔离压测，生成实测报告。
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

interface E4Payload {
  electronVersion: string
  generatedAt: string
  results: Array<{
    mode: 'in-main' | 'utility-process'
    mainEventLoopMaxLagMs: number
    mainEventLoopP95LagMs: number
    diffComputeMs: number
    abortLatencyAvgMs: number
    abortLatencyP95Ms: number
    mainWindowSurvivedWorkerCrash: boolean
    workerRestartAndRecoverMs: number | null
    recoveredAndSwitchedHttp200: boolean
    recoveredModel: string
    debuggingComplexity: string
  }>
}

async function main(): Promise<void> {
  const rootDir = resolve(import.meta.dirname, '..')
  const buildDir = join(import.meta.dirname, 'e4-electron', '.dist')
  const resultsDir = join(import.meta.dirname, 'results')
  mkdirSync(buildDir, { recursive: true })
  mkdirSync(resultsDir, { recursive: true })

  const mainOut = join(buildDir, 'e4-main.mjs')
  const workerOut = join(buildDir, 'e4-worker.mjs')

  // 用 Bun 将 TS 快速编译成 Electron Node 可直接执行的 ESM 产物
  execFileSync(
    'bun',
    [
      'build',
      join(import.meta.dirname, 'e4-electron', 'e4-main.ts'),
      '--target=node',
      '--format=esm',
      '--external=electron',
      `--outfile=${mainOut}`,
    ],
    { stdio: 'inherit' },
  )
  execFileSync(
    'bun',
    [
      'build',
      join(import.meta.dirname, 'e4-electron', 'e4-worker.ts'),
      '--target=node',
      '--format=esm',
      '--external=electron',
      `--outfile=${workerOut}`,
    ],
    { stdio: 'inherit' },
  )

  const outputJson = join(resultsDir, 'e4-report.json')
  const electronBin = join(rootDir, 'node_modules', '.bin', 'electron')

  execFileSync(electronBin, [mainOut], {
    stdio: 'inherit',
    env: {
      ...process.env,
      E4_OUTPUT_JSON: outputJson,
      E4_WORKER_SCRIPT: workerOut,
    },
  })

  const payload = JSON.parse(readFileSync(outputJson, 'utf8')) as E4Payload
  const mdLines = [
    `# E4 Electron 运行时隔离对比实测报告（主进程 vs utilityProcess）`,
    ``,
    `- 实测 Electron 版本：\`${payload.electronVersion}\``,
    `- 压测负载：5,000 行大 Diff 计算 × 3 + 200 帧高频事件推送 + 5 次持续刷屏 \`bash\` 子进程实时 Abort + 工作进程致命崩溃后重启恢复 JSONL 并切至 \`deepseek-v4.1\``,
    ``,
    `| 运行模式 | 主进程事件循环最大阻塞(ms) | 主进程 P95 阻塞(ms) | 大 Diff 计算均值(ms) | Abort 平均响应(ms) | Abort P95(ms) | 工作崩溃后主窗口存活 | 崩溃重启+JSONL恢复切换耗时(ms) | 恢复切模型 HTTP 200 |`,
    `|---|---:|---:|---:|---:|---:|---|---:|---|`,
    ...payload.results.map(
      (r) =>
        `| \`${r.mode}\` | ${r.mainEventLoopMaxLagMs} | ${r.mainEventLoopP95LagMs} | ${r.diffComputeMs} | ${r.abortLatencyAvgMs} | ${r.abortLatencyP95Ms} | ${r.mainWindowSurvivedWorkerCrash ? 'YES' : 'NO'} | ${r.workerRestartAndRecoverMs ?? '-'} | ${r.recoveredAndSwitchedHttp200 ? `PASS (\`${r.recoveredModel}\`)` : '-'} |`,
    ),
  ]

  const mdPath = join(resultsDir, 'e4-report.md')
  writeFileSync(mdPath, `${mdLines.join('\n')}\n`, 'utf8')
  console.log(mdLines.join('\n'))

  const utility = payload.results.find((r) => r.mode === 'utility-process')
  if (!utility || !utility.mainWindowSurvivedWorkerCrash || !utility.recoveredAndSwitchedHttp200) {
    process.exitCode = 1
  }
}

void main()
