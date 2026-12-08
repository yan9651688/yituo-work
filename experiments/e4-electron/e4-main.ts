/**
 * E4 实验：真实 Electron 43 主进程压测宿主
 * 同等负载下对比：
 * - 模式 A（in-main）：代理循环 + 5000 行大 Diff + 原子工具直接运行在 Electron 主进程
 * - 模式 B（utility-process）：运行在独立 Electron utilityProcess，经 parentPort 传递不可变事件流
 */

import { app, utilityProcess, type UtilityProcess } from 'electron'
import { createTwoFilesPatch } from 'diff'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentEngine,
  discoverModelsForToken,
  SessionStore,
  type TokenPoolEntry,
} from '../../packages/core/src/index'
import { YituoSimGateway } from '../lib/yituo-sim-gateway'

interface ModeBenchmark {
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
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return Number(sorted[idx]!.toFixed(2))
}

function startEventLoopLagProbe(intervalMs = 10): () => { maxMs: number; p95Ms: number } {
  const lags: number[] = []
  let expected = performance.now() + intervalMs
  const timer = setInterval(() => {
    const now = performance.now()
    const lag = Math.max(0, now - expected)
    lags.push(lag)
    expected = now + intervalMs
  }, intervalMs)
  return () => {
    clearInterval(timer)
    return {
      maxMs: lags.length ? Number(Math.max(...lags).toFixed(2)) : 0,
      p95Ms: percentile(lags, 95),
    }
  }
}

async function benchmarkInMain(baseUrl: string, sim: YituoSimGateway, workDir: string): Promise<ModeBenchmark> {
  const stopProbe = startEventLoopLagProbe(10)

  // 1. 负载压测：在主进程连续计算 3 次 5000 行大 Diff + 高频事件循环
  const lines = 5000
  const before = Array.from({ length: lines }, (_, i) => `export const item_${i} = ${i}; // keep`).join('\n')
  const after = Array.from(
    { length: lines },
    (_, i) => (i % 17 === 0 ? `export const item_${i} = ${i * 2}; // updated` : `export const item_${i} = ${i}; // keep`),
  ).join('\n')
  let totalDiffMs = 0
  for (let round = 0; round < 3; round++) {
    const t0 = performance.now()
    createTwoFilesPatch('a/big.ts', 'b/big.ts', before, after, '', '', { context: 3 })
    totalDiffMs += performance.now() - t0
    await new Promise((r) => setTimeout(r, 15))
  }
  const lagStats = stopProbe()

  // 2. 取消响应延迟（5 次真实 bash 持续刷屏子进程 abort）
  const token: TokenPoolEntry = {
    id: 'primary',
    label: '仿真令牌',
    group: 'default',
    source: 'device-auth',
    apiKey: 'sk-sim-e4',
    baseUrl,
  }
  const models = await discoverModelsForToken(token)
  const codex = models.find((m) => m.vendor === 'codex')!
  const abortLatencies: number[] = []

  for (let i = 0; i < 5; i++) {
    sim.setPlanner(() => ({
      text: '启动刷屏命令',
      toolCalls: [
        {
          id: `e4_inmain_bash_${i}`,
          name: 'bash',
          arguments: { command: 'while true; do echo "tick"; sleep 0.05; done' },
        },
      ],
    }))
    const sessionPath = join(workDir, `inmain-${i}.jsonl`)
    const session = SessionStore.create(sessionPath, workDir)
    const engine = new AgentEngine({
      session,
      binding: { model: codex, token, thinkingLevel: 'high' },
      cwd: workDir,
      artifactDir: join(workDir, 'artifacts'),
      approvalMode: 'auto-all',
    })

    let abortSentAt = 0
    engine.subscribe((evt) => {
      if (evt.type === 'tool_execution_start') {
        setTimeout(() => {
          abortSentAt = performance.now()
          engine.abort()
        }, 60)
      }
    })
    await engine.prompt('执行长命令')
    const elapsed = performance.now() - abortSentAt
    abortLatencies.push(elapsed)
  }

  return {
    mode: 'in-main',
    mainEventLoopMaxLagMs: lagStats.maxMs,
    mainEventLoopP95LagMs: lagStats.p95Ms,
    diffComputeMs: Number((totalDiffMs / 3).toFixed(2)),
    abortLatencyAvgMs: Number((abortLatencies.reduce((a, b) => a + b, 0) / abortLatencies.length).toFixed(2)),
    abortLatencyP95Ms: percentile(abortLatencies, 95),
    // 同进程内未捕获异常 / V8 OOM 会直接导致主进程和所有窗口崩溃（无法进程级隔离）
    mainWindowSurvivedWorkerCrash: false,
    workerRestartAndRecoverMs: null,
    recoveredAndSwitchedHttp200: false,
    recoveredModel: '-',
    debuggingComplexity: '低（单进程断点），但无崩溃隔离且重负载阻塞 UI 主事件循环',
  }
}

async function spawnWorker(workerScript: string): Promise<UtilityProcess> {
  const child = utilityProcess.fork(workerScript, [], { stdio: 'pipe' })
  await new Promise<void>((resolve, reject) => {
    const onMsg = (msg: unknown): void => {
      if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'ready') {
        child.off('message', onMsg)
        resolve()
      }
    }
    child.on('message', onMsg)
    child.once('exit', (code) => reject(new Error(`worker exited prematurely: ${code}`)))
  })
  return child
}

async function benchmarkUtilityProcess(
  workerScript: string,
  baseUrl: string,
  sim: YituoSimGateway,
  workDir: string,
): Promise<ModeBenchmark> {
  let worker = await spawnWorker(workerScript)

  const callWorker = <T extends Record<string, unknown>>(
    cmd: Record<string, unknown>,
    onExtra?: (msg: Record<string, unknown>) => void,
  ): Promise<T> =>
    new Promise((resolve, reject) => {
      const id = String(cmd.id)
      const onMsg = (raw: unknown): void => {
        const msg = raw as Record<string, unknown>
        if (msg.type === 'result' && msg.id === id) {
          worker.off('message', onMsg)
          worker.off('exit', onExit)
          resolve(msg as T)
        } else {
          onExtra?.(msg)
        }
      }
      const onExit = (code: number): void => {
        worker.off('message', onMsg)
        reject(new Error(`worker exited with code ${code}`))
      }
      worker.on('message', onMsg)
      worker.once('exit', onExit)
      worker.postMessage(cmd)
    })

  // 1. 负载压测：worker 连续执行 3 次 5000 行大 Diff + 600 条高频事件推送，测量主进程事件循环延迟
  const stopProbe = startEventLoopLagProbe(10)
  let totalDiffMs = 0
  for (let round = 0; round < 3; round++) {
    const res = await callWorker<{ diffMs: number }>({
      id: `diff-${round}`,
      type: 'heavy-diff-and-stream',
      payload: { lines: 5000 },
    })
    totalDiffMs += res.diffMs
    await new Promise((r) => setTimeout(r, 15))
  }
  const lagStats = stopProbe()

  // 2. 取消响应延迟（5 次跨进程 abort 实测）
  const abortLatencies: number[] = []
  let lastSessionPath = ''
  for (let i = 0; i < 5; i++) {
    sim.setPlanner(() => ({
      text: '启动刷屏命令',
      toolCalls: [
        {
          id: `e4_worker_bash_${i}`,
          name: 'bash',
          arguments: { command: 'while true; do echo "tick"; sleep 0.05; done' },
        },
      ],
    }))
    lastSessionPath = join(workDir, `worker-${i}.jsonl`)
    let abortSentAt = 0
    await callWorker(
      {
        id: `bash-${i}`,
        type: 'run-abortable-bash',
        payload: {
          cwd: workDir,
          artifactDir: join(workDir, 'artifacts'),
          sessionPath: lastSessionPath,
          baseUrl,
        },
      },
      (extra) => {
        if (extra.type === 'tool-started') {
          setTimeout(() => {
            abortSentAt = performance.now()
            worker.postMessage({ id: `abort-${i}`, type: 'abort' })
          }, 60)
        }
      },
    )
    abortLatencies.push(performance.now() - abortSentAt)
  }

  // 3. 真实崩溃隔离 + 自动重启 + 从树状 JSONL 无损恢复并切模型（Codex -> DeepSeek-v4.1）继续！
  const crashStarted = performance.now()
  const exitPromise = new Promise<number>((resolve) => {
    worker.once('exit', (code) => resolve(code))
  })
  worker.postMessage({ id: 'crash-1', type: 'crash-fatal' })
  await exitPromise

  // 主进程完全存活！立即重启新 utilityProcess 并从 JSONL 恢复切 DeepSeek-v4.1 续跑
  worker = await spawnWorker(workerScript)
  sim.setPlanner(() => ({
    thinking: '已从崩溃后的树状 JSONL 恢复全部历史',
    text: '恢复成功并已切换至 deepseek-v4.1 继续执行。',
  }))
  const recovered = await callWorker<{
    stopReason: string
    recoveredEntries: number
    activeModel: string
    httpStatus: number
  }>({
    id: 'recover-1',
    type: 'recover-and-switch',
    payload: {
      cwd: workDir,
      artifactDir: join(workDir, 'artifacts'),
      sessionPath: lastSessionPath,
      baseUrl,
      targetVendor: 'deepseek',
    },
  })
  const restartAndRecoverMs = Number((performance.now() - crashStarted).toFixed(2))
  worker.kill()

  return {
    mode: 'utility-process',
    mainEventLoopMaxLagMs: lagStats.maxMs,
    mainEventLoopP95LagMs: lagStats.p95Ms,
    diffComputeMs: Number((totalDiffMs / 3).toFixed(2)),
    abortLatencyAvgMs: Number((abortLatencies.reduce((a, b) => a + b, 0) / abortLatencies.length).toFixed(2)),
    abortLatencyP95Ms: percentile(abortLatencies, 95),
    mainWindowSurvivedWorkerCrash: true,
    workerRestartAndRecoverMs: restartAndRecoverMs,
    recoveredAndSwitchedHttp200: recovered.httpStatus === 200 && recovered.stopReason === 'stop',
    recoveredModel: recovered.activeModel,
    debuggingComplexity: '中等（需双进程日志与 typed IPC），换取强崩溃隔离与零 UI 卡顿',
  }
}

void app.whenReady().then(async () => {
  const outputPath = process.env.E4_OUTPUT_JSON!
  const workerScript = process.env.E4_WORKER_SCRIPT!
  const workDir = mkdtempSync(join(tmpdir(), 'yituo-e4-'))
  const sim = new YituoSimGateway()

  try {
    const baseUrl = await sim.start()
    const inMain = await benchmarkInMain(baseUrl, sim, workDir)
    const inUtility = await benchmarkUtilityProcess(workerScript, baseUrl, sim, workDir)

    writeFileSync(
      outputPath,
      `${JSON.stringify({ electronVersion: process.versions.electron, generatedAt: new Date().toISOString(), results: [inMain, inUtility] }, null, 2)}\n`,
      'utf8',
    )
  } catch (err) {
    console.error('[E4 ERROR]', err)
    process.exitCode = 1
  } finally {
    await sim.stop()
    rmSync(workDir, { recursive: true, force: true })
    app.quit()
  }
})
