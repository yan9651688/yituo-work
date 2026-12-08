/**
 * E4 实验：独立 utilityProcess 工作进程入口
 * 承载无头核心包 @yituo-work/core（AgentEngine / 4 原子工具 / 大 Diff 计算 / 树状 JSONL 会话恢复）
 */

import { createTwoFilesPatch } from 'diff'
import {
  AgentEngine,
  discoverModelsForToken,
  SessionStore,
  type ActiveModelBinding,
  type TokenPoolEntry,
} from '../../packages/core/src/index'

interface WorkerCmd {
  id: string
  type:
    | 'heavy-diff-and-stream'
    | 'run-abortable-bash'
    | 'abort'
    | 'crash-fatal'
    | 'recover-and-switch'
  payload?: Record<string, unknown>
}

let activeAbortController: AbortController | undefined
let activeEngine: AgentEngine | undefined

function reply(msg: Record<string, unknown>): void {
  process.parentPort?.postMessage(msg)
}

process.parentPort?.on('message', async (event) => {
  const cmd = event.data as WorkerCmd
  if (!cmd || typeof cmd !== 'object') return

  if (cmd.type === 'heavy-diff-and-stream') {
    const lines = Number(cmd.payload?.lines ?? 5000)
    const before = Array.from({ length: lines }, (_, i) => `export const item_${i} = ${i}; // keep`).join('\n')
    const after = Array.from(
      { length: lines },
      (_, i) => (i % 17 === 0 ? `export const item_${i} = ${i * 2}; // updated` : `export const item_${i} = ${i}; // keep`),
    ).join('\n')
    const t0 = performance.now()
    const patch = createTwoFilesPatch('a/big.ts', 'b/big.ts', before, after, '', '', { context: 3 })
    // 模拟 50 轮长对话事件流高频推送
    for (let i = 0; i < 200; i++) {
      reply({ type: 'stream-chunk', seq: i, size: 128 })
    }
    reply({
      type: 'result',
      id: cmd.id,
      diffMs: Number((performance.now() - t0).toFixed(2)),
      patchBytes: Buffer.byteLength(patch, 'utf8'),
    })
    return
  }

  if (cmd.type === 'run-abortable-bash') {
    const cwd = String(cmd.payload?.cwd ?? process.cwd())
    const artifactDir = String(cmd.payload?.artifactDir ?? cwd)
    const sessionPath = String(cmd.payload?.sessionPath)
    const baseUrl = String(cmd.payload?.baseUrl)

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
    const session = SessionStore.create(sessionPath, cwd, { title: 'E4 中断与恢复测试' })
    activeEngine = new AgentEngine({
      session,
      binding: { model: codex, token, thinkingLevel: 'high' },
      cwd,
      artifactDir,
      approvalMode: 'auto-all',
    })
    activeEngine.subscribe((evt) => {
      if (evt.type === 'tool_execution_start') {
        reply({ type: 'tool-started', id: cmd.id, toolName: evt.toolName })
      }
    })
    const summary = await activeEngine.prompt('请执行持续刷屏命令并等待中止信号')
    reply({ type: 'result', id: cmd.id, stopReason: summary.stopReason })
    return
  }

  if (cmd.type === 'abort') {
    activeAbortController?.abort()
    activeEngine?.abort()
    reply({ type: 'abort-ack', id: cmd.id })
    return
  }

  if (cmd.type === 'crash-fatal') {
    // 模拟未捕获异常导致工作进程直接崩溃退出
    setTimeout(() => {
      throw new Error('SIMULATED_FATAL_WORKER_CRASH')
    }, 5)
    return
  }

  if (cmd.type === 'recover-and-switch') {
    const cwd = String(cmd.payload?.cwd ?? process.cwd())
    const artifactDir = String(cmd.payload?.artifactDir ?? cwd)
    const sessionPath = String(cmd.payload?.sessionPath)
    const baseUrl = String(cmd.payload?.baseUrl)
    const targetVendor = String(cmd.payload?.targetVendor ?? 'deepseek') as 'codex' | 'claude' | 'deepseek'

    const token: TokenPoolEntry = {
      id: 'primary',
      label: '仿真令牌',
      group: 'default',
      source: 'device-auth',
      apiKey: 'sk-sim-e4',
      baseUrl,
    }
    const models = await discoverModelsForToken(token)
    const targetModel = models.find((m) => m.vendor === targetVendor)!
    const binding: ActiveModelBinding = { model: targetModel, token, thinkingLevel: 'high' }

    const recovered = SessionStore.open(sessionPath)
    const engine = new AgentEngine({
      session: recovered,
      binding,
      cwd,
      artifactDir,
      approvalMode: 'auto-all',
    })
    await engine.switchModel(binding)
    const summary = await engine.prompt('崩溃重启后由新模型无缝接力确认')
    reply({
      type: 'result',
      id: cmd.id,
      stopReason: summary.stopReason,
      recoveredEntries: recovered.entries.length,
      activeModel: engine.activeBinding.model.id,
      httpStatus: summary.metrics[0]?.httpStatus ?? 0,
    })
  }
})

reply({ type: 'ready' })
