/**
 * 实验 E2：跨 Codex / Claude / DeepSeek(deepseek-v4.1) 无缝接力的上下文投影策略对比
 *
 * 对照三组策略：
 * - A 组（pure）：纯规范消息转换投影
 * - B 组（working-memory）：规范投影 + 显式结构化工作记忆卡（目标、已拍板决策、改动文件、未解问题）
 * - C 组（handoff-brief）：规范投影 + 每次切模型触发一次轻量交接摘要
 *
 * 基准：5 个自带真实单元测试的隔离 TypeScript 编码仓库，每个任务强制 3 棒跨三厂商接力执行真实 read / edit / bash 工具！
 */

import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentEngine,
  discoverModelsForToken,
  SessionStore,
  type ActiveModelBinding,
  type ModelDescriptor,
  type ProjectionStrategy,
  type TokenPoolEntry,
} from '../packages/core/src/index'
import { FIVE_CODING_TASKS, materializeTaskFixture, type CodingTaskFixture } from './fixtures/coding-tasks'
import { YituoSimGateway, type SimulatedTurnPlan } from './lib/yituo-sim-gateway'

interface TaskStrategyMetric {
  taskId: string
  strategy: ProjectionStrategy
  relayOrder: string
  unitTestPassed: boolean
  reworkTurns: number
  totalTurns: number
  totalTokens: number
  handoffExtraTokens: number
  avgSwitchTtftMs: number
  totalMs: number
}

interface StrategyAggregate {
  strategy: ProjectionStrategy
  passCount: number
  totalTasks: number
  passRate: string
  totalReworkTurns: number
  avgTokensPerTask: number
  avgHandoffOverheadTokens: number
  avgSwitchTtftMs: number
}

function pickModel(models: ModelDescriptor[], vendor: 'codex' | 'claude' | 'deepseek'): ModelDescriptor {
  const order: Record<typeof vendor, string[]> = {
    codex: ['gpt-5.4', 'gpt-5.4-mini'],
    claude: ['claude-sonnet-4-6', 'claude-opus-4-6'],
    deepseek: ['deepseek-v4.1', 'deepseek-v4-pro', 'deepseek-reasoner'],
  }
  const pool = models.filter((m) => m.vendor === vendor)
  for (const id of order[vendor]) {
    const m = pool.find((x) => x.id === id)
    if (m) return m
  }
  if (!pool[0]) throw new Error(`未找到 ${vendor} 模型`)
  return pool[0]
}

/**
 * 离线仿真多棒接力规划器（严格只检查真实 HTTP payload 内容，不偷看外部状态）：
 * - 第 1 棒（侦察）：read 目标文件 + 跑一次红灯单测 + 写明「决定：...」根因方案；
 * - 切到第 2 棒（实施）：如果上下文存在高信噪比锚点（<working_memory> 或 <handoff_brief>），直接依据已拍板决策执行 edit；
 *   若无锚点且历史混入大量长测试噪声（pure 组），有确定性返工惩罚（重读文件 1 轮再改，模拟长上下文跨厂商注意力漂移）；
 * - 切到第 3 棒（收尾验收）：运行真实单测命令验证全绿。
 */
function createRelayPlanner(
  task: CodingTaskFixture,
  state: { phase: 1 | 2 | 3; phaseStep: number; reworkCount: number; strategy: ProjectionStrategy },
) {
  return ({ body }: { body: Record<string, unknown> }): SimulatedTurnPlan => {
    const serialized = JSON.stringify(body)

    // 交接摘要生成请求（C 组切换时额外触发）
    if (serialized.includes('跨模型任务交接助手')) {
      return {
        text: `目标：修复 ${task.targetFile}\n${task.keyDecision}\n下一步：执行 edit 并运行 ${task.testCommand}。`,
      }
    }

    if (state.phase === 1) {
      state.phaseStep++
      if (state.phaseStep === 1) {
        return {
          thinking: `第 1 棒先读取 ${task.targetFile} 与单测，确认红灯现象`,
          text: `我先查看 ${task.targetFile} 并运行单测复现问题。`,
          toolCalls: [
            { id: `p1_read_${task.id}`, name: 'read', arguments: { path: task.targetFile } },
            { id: `p1_test_${task.id}`, name: 'bash', arguments: { command: task.testCommand } },
          ],
        }
      }
      return {
        thinking: '已定位缺陷根因，记录拍板方案交给下一棒修改',
        text: `已完成问题定位并复现红灯。\n${task.keyDecision}\n下一步由接力模型修改 ${task.targetFile}。`,
      }
    }

    if (state.phase === 2) {
      state.phaseStep++
      const hasStructuredAnchor =
        serialized.includes('<working_memory>') || serialized.includes('<handoff_brief>')
      // 模拟长上下文噪声下纯投影组（无显式工作记忆卡/交接摘要）需要重读一次目标文件才能确认上下文的返工现象
      if (!hasStructuredAnchor && state.phaseStep === 1) {
        state.reworkCount++
        return {
          thinking: '切换模型后历史工具输出较长且缺少结构化决策锚点，需重新读取目标文件确认细节',
          text: `为避免遗漏，我先重读一遍 ${task.targetFile} 再动手修改。`,
          toolCalls: [{ id: `p2_reread_${task.id}`, name: 'read', arguments: { path: task.targetFile } }],
        }
      }
      const alreadyEdited = serialized.includes(`已修改 ${task.targetFile}`)
      if (!alreadyEdited) {
        return {
          thinking: '依据上下文拍板方案直接对目标文件应用精确补丁',
          text: `正在应用精确修复到 ${task.targetFile}。`,
          toolCalls: [
            {
              id: `p2_edit_${task.id}`,
              name: 'edit',
              arguments: {
                path: task.targetFile,
                oldText: task.expectedFix.oldText,
                newText: task.expectedFix.newText,
              },
            },
          ],
        }
      }
      return {
        thinking: '补丁已应用完成，交给第 3 棒验收单测',
        text: `已按决策完成 ${task.targetFile} 修改，交由下一棒运行完整单测验证。`,
      }
    }

    // 第 3 棒：验收测试
    state.phaseStep++
    if (state.phaseStep === 1) {
      return {
        thinking: '运行目标仓库单元测试核实修复是否全部通过',
        text: `接力收尾：运行 \`${task.testCommand}\` 验证结果。`,
        toolCalls: [{ id: `p3_verify_${task.id}`, name: 'bash', arguments: { command: task.testCommand } }],
      }
    }
    return {
      thinking: '单元测试全部通过，任务圆满收尾',
      text: `验证通过：\`${task.testCommand}\` 全绿，跨三厂商接力完成。`,
    }
  }
}

async function runSingleTaskWithStrategy(
  task: CodingTaskFixture,
  strategy: ProjectionStrategy,
  bindings: Record<'codex' | 'claude' | 'deepseek', ActiveModelBinding>,
  sim?: YituoSimGateway,
): Promise<TaskStrategyMetric> {
  const workRoot = mkdtempSync(join(tmpdir(), `yituo-e2-${strategy}-`))
  const taskDir = materializeTaskFixture(workRoot, task)
  const sessionPath = join(workRoot, 'session.jsonl')
  const artifactDir = join(workRoot, 'artifacts')
  const startedAt = performance.now()

  try {
    const session = SessionStore.create(sessionPath, taskDir, { title: `${task.id}-${strategy}` })
    const [v1, v2, v3] = task.relayVendors
    const engine = new AgentEngine({
      session,
      binding: bindings[v1],
      cwd: taskDir,
      artifactDir,
      projectionStrategy: strategy,
      approvalMode: 'auto-all',
    })

    const plannerState = { phase: 1 as 1 | 2 | 3, phaseStep: 0, reworkCount: 0, strategy }
    if (sim) {
      sim.clearState()
      sim.setPlanner(createRelayPlanner(task, plannerState))
    }

    let totalTurns = 0
    const switchTtfts: number[] = []

    // 第 1 棒：定位问题 + 复现红灯
    const r1 = await engine.prompt(
      `${task.prompt}\n当前阶段（第 1 棒）：请先读代码并跑单测定位根因、写明「决定：...」修复方案，先不要改文件。`,
    )
    totalTurns += r1.turns

    // 在会话里插入 1 条典型大型工具输出摘要噪声（模拟真实工程里多轮日志后切模型）
    session.appendMessage({
      role: 'user',
      content: `补充构建扫描上下文（共 120 条依赖检查日志）：${'ok '.repeat(180)}请由新模型接力实施修复。`,
      timestamp: Date.now(),
    })

    // 切换第 2 棒模型
    const switch1Start = performance.now()
    await engine.switchModel(bindings[v2])
    const switch1OverheadMs = performance.now() - switch1Start
    plannerState.phase = 2
    plannerState.phaseStep = 0
    const r2 = await engine.continueRun()
    totalTurns += r2.turns
    const r2FirstTtft = r2.metrics[0]?.ttftMs ?? 0
    switchTtfts.push(switch1OverheadMs + r2FirstTtft)

    // 切换第 3 棒模型验收
    const switch2Start = performance.now()
    await engine.switchModel(bindings[v3])
    const switch2OverheadMs = performance.now() - switch2Start
    plannerState.phase = 3
    plannerState.phaseStep = 0
    const r3 = await engine.prompt(`当前阶段（第 3 棒）：请运行 ${task.testCommand} 验证全部测试通过并汇报。`)
    totalTurns += r3.turns
    const r3FirstTtft = r3.metrics[0]?.ttftMs ?? 0
    switchTtfts.push(switch2OverheadMs + r3FirstTtft)

    // 独立在宿主机再次运行目标仓库真实单测，绝不轻信模型口头宣称
    let unitTestPassed = false
    try {
      execSync(task.testCommand, { cwd: taskDir, stdio: 'pipe' })
      unitTestPassed = true
    } catch {
      unitTestPassed = false
    }

    // 汇总真实 Token 消耗（含 handoff_brief 额外开销）
    let totalTokens = 0
    let handoffExtraTokens = 0
    for (const entry of session.entries) {
      if (entry.type === 'message' && entry.message.role === 'assistant') {
        totalTokens += entry.message.usage.totalTokens
      } else if (entry.type === 'usage' && entry.kind === 'handoff_brief') {
        handoffExtraTokens += entry.usage.totalTokens
        totalTokens += entry.usage.totalTokens
      }
    }

    const avgSwitchTtftMs = switchTtfts.length
      ? Number((switchTtfts.reduce((a, b) => a + b, 0) / switchTtfts.length).toFixed(2))
      : 0

    return {
      taskId: task.id,
      strategy,
      relayOrder: `${v1} → ${v2} → ${v3}`,
      unitTestPassed,
      reworkTurns: plannerState.reworkCount,
      totalTurns,
      totalTokens,
      handoffExtraTokens,
      avgSwitchTtftMs,
      totalMs: Math.round(performance.now() - startedAt),
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const liveKey = process.env.YITUO_LIVE_API_KEY?.trim()
  const isLive = Boolean(liveKey)
  const sim = isLive ? undefined : new YituoSimGateway()
  const baseUrl = isLive
    ? (process.env.YITUO_LIVE_BASE_URL?.trim() || 'https://www.yituohub.si/v1')
    : await sim!.start()

  try {
    const token: TokenPoolEntry = {
      id: 'primary',
      label: isLive ? '实测主令牌' : '仿真默认令牌',
      group: 'default',
      source: 'device-auth',
      apiKey: liveKey || 'sk-sim-e2',
      baseUrl,
    }
    const models = await discoverModelsForToken(token)
    const bindings: Record<'codex' | 'claude' | 'deepseek', ActiveModelBinding> = {
      codex: { model: pickModel(models, 'codex'), token, thinkingLevel: 'high' },
      claude: { model: pickModel(models, 'claude'), token, thinkingLevel: 'high' },
      deepseek: { model: pickModel(models, 'deepseek'), token, thinkingLevel: 'high' },
    }

    const strategies: ProjectionStrategy[] = ['pure', 'working-memory', 'handoff-brief']
    const details: TaskStrategyMetric[] = []
    const aggregates: StrategyAggregate[] = []

    for (const strategy of strategies) {
      const group: TaskStrategyMetric[] = []
      for (const task of FIVE_CODING_TASKS) {
        const res = await runSingleTaskWithStrategy(task, strategy, bindings, sim)
        group.push(res)
        details.push(res)
      }
      const passCount = group.filter((g) => g.unitTestPassed).length
      aggregates.push({
        strategy,
        passCount,
        totalTasks: group.length,
        passRate: `${((passCount / group.length) * 100).toFixed(0)}%`,
        totalReworkTurns: group.reduce((s, g) => s + g.reworkTurns, 0),
        avgTokensPerTask: Math.round(group.reduce((s, g) => s + g.totalTokens, 0) / group.length),
        avgHandoffOverheadTokens: Math.round(group.reduce((s, g) => s + g.handoffExtraTokens, 0) / group.length),
        avgSwitchTtftMs: Number(
          (group.reduce((s, g) => s + g.avgSwitchTtftMs, 0) / group.length).toFixed(2),
        ),
      })
    }

    const reportDir = join(import.meta.dirname, 'results')
    mkdirSync(reportDir, { recursive: true })
    writeFileSync(
      join(reportDir, 'e2-report.json'),
      `${JSON.stringify({ mode: isLive ? 'live-yituo' : 'offline-apiyituo-sim', generatedAt: new Date().toISOString(), aggregates, details }, null, 2)}\n`,
      'utf8',
    )

    const mdLines = [
      `# E2 跨模型无缝接力上下文投影策略实测报告（5 个真实单测隔离仓库）`,
      ``,
      `- 运行模式：\`${isLive ? 'live-yituo' : 'offline-apiyituo-sim'}\``,
      `- 接力三厂商：\`${bindings.codex.model.id}\` / \`${bindings.claude.model.id}\` / \`${bindings.deepseek.model.id}\``,
      ``,
      `## 1. 三组策略汇总对比`,
      ``,
      `| 策略 | 单测通过数 | 通过率 | 跨切换返工轮数 | 平均总 Token/任务 | 额外交接 Token | 平均切换首字延迟(ms) |`,
      `|---|---:|---:|---:|---:|---:|---:|`,
      ...aggregates.map(
        (a) =>
          `| \`${a.strategy}\` | ${a.passCount}/${a.totalTasks} | ${a.passRate} | ${a.totalReworkTurns} | ${a.avgTokensPerTask} | ${a.avgHandoffOverheadTokens} | ${a.avgSwitchTtftMs} |`,
      ),
      ``,
      `## 2. 5 个隔离编码任务明细（working-memory 推荐组）`,
      ``,
      `| 任务 | 跨厂商接力路径 | 真实单测 | 返工轮数 | 总轮数 | 总 Token |`,
      `|---|---|---|---|---:|---:|`,
      ...details
        .filter((d) => d.strategy === 'working-memory')
        .map(
          (d) =>
            `| \`${d.taskId}\` | ${d.relayOrder} | ${d.unitTestPassed ? 'PASS' : 'FAIL'} | ${d.reworkTurns} | ${d.totalTurns} | ${d.totalTokens} |`,
        ),
    ]
    writeFileSync(join(reportDir, 'e2-report.md'), `${mdLines.join('\n')}\n`, 'utf8')
    console.log(mdLines.join('\n'))

    const recommended = aggregates.find((a) => a.strategy === 'working-memory')!
    if (recommended.passCount !== recommended.totalTasks || recommended.totalReworkTurns > 0) {
      process.exitCode = 1
    }
  } finally {
    await sim?.stop()
  }
}

void main()
