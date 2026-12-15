/**
 * 实验 E6：异构多令牌池「大脑-执行者」智能路由定量对照实验
 *
 * 使用本地参考价、模拟输入和假定的缓存状态，在 20 条分层开发任务（含简单问答、单文件修 Bug、
 * 深上下文 30k 热缓存追问、带图 UI 排查、跨文件架构重构）上定量对比 4 套策略：
 * - Baseline A：全程锁死顶级大脑模型（claude-fable-5）
 * - Baseline B：每个任务前置顶级大脑模型（claude-fable-5）做派单路由器
 * - Strategy C：L0 本地规则 + Prompt Cache Affinity + L1 便宜快模路由
 * - Strategy D：Strategy C + 复杂任务「大脑 1 轮极简定盘 → 执行模型落地」分层接力
 */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  computeModelPoolTopology,
  createFallbackPricingCatalog,
  estimateTurnCostLocal,
  routeTurnLocal,
  type CanonicalMessage,
  type ModelDescriptor,
} from '../packages/core/src'

interface BenchTask {
  id: string
  category: 'simple' | 'warm-cache-followup' | 'single-file' | 'vision' | 'complex-refactor'
  prompt: string
  historyTokens: number
  hasImage?: boolean
  turns: number
  outputTokensPerTurn: number
  lastModelId?: string
}

const MODELS: ModelDescriptor[] = [
  {
    id: 'claude-fable-5',
    displayName: 'claude-fable-5',
    vendor: 'claude',
    protocol: 'anthropic-messages',
    supportedEndpoints: ['anthropic'],
    supportsServerCompact: false,
    supportsReasoning: true,
    supportsVision: true,
    contextWindow: 200_000,
    tokenId: 'tok-claude',
    tokenLabel: 'Claude 顶级池',
    tokenGroup: 'default',
  },
  {
    id: 'gpt-5.4',
    displayName: 'gpt-5.4',
    vendor: 'codex',
    protocol: 'openai-responses',
    supportedEndpoints: ['openai-response'],
    supportsServerCompact: true,
    supportsReasoning: true,
    supportsVision: true,
    contextWindow: 272_000,
    tokenId: 'tok-codex',
    tokenLabel: 'Codex 池',
    tokenGroup: 'default',
  },
  {
    id: 'claude-sonnet-4-6',
    displayName: 'claude-sonnet-4-6',
    vendor: 'claude',
    protocol: 'anthropic-messages',
    supportedEndpoints: ['anthropic'],
    supportsServerCompact: false,
    supportsReasoning: true,
    supportsVision: true,
    contextWindow: 200_000,
    tokenId: 'tok-claude',
    tokenLabel: 'Claude 顶级池',
    tokenGroup: 'default',
  },
  {
    id: 'deepseek-v4.1',
    displayName: 'deepseek-v4.1',
    vendor: 'deepseek',
    protocol: 'deepseek-chat',
    supportedEndpoints: ['openai'],
    supportsServerCompact: false,
    supportsReasoning: true,
    supportsVision: false,
    contextWindow: 128_000,
    tokenId: 'tok-ds',
    tokenLabel: 'DeepSeek 专组',
    tokenGroup: 'default',
  },
  {
    id: 'deepseek-v4.1-flash',
    displayName: 'deepseek-v4.1-flash',
    vendor: 'deepseek',
    protocol: 'deepseek-chat',
    supportedEndpoints: ['openai'],
    supportsServerCompact: false,
    supportsReasoning: false,
    supportsVision: false,
    contextWindow: 128_000,
    tokenId: 'tok-ds',
    tokenLabel: 'DeepSeek 专组',
    tokenGroup: 'default',
  },
]

function makeSyntheticHistory(targetTokens: number, lastModelId?: string): CanonicalMessage[] {
  if (targetTokens <= 0) return []
  const chunkChars = Math.max(100, targetTokens * 3)
  const msgs: CanonicalMessage[] = [
    { role: 'user', content: 'A'.repeat(Math.floor(chunkChars * 0.5)), timestamp: 1 },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'B'.repeat(Math.floor(chunkChars * 0.5)) }],
      vendor: lastModelId?.startsWith('claude') ? 'claude' : lastModelId?.startsWith('gpt') ? 'codex' : 'deepseek',
      protocol: lastModelId?.startsWith('claude') ? 'anthropic-messages' : lastModelId?.startsWith('gpt') ? 'openai-responses' : 'deepseek-chat',
      model: lastModelId ?? 'claude-fable-5',
      usage: { inputTokens: targetTokens, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: targetTokens + 200 },
      stopReason: 'stop',
      timestamp: 2,
    },
  ]
  return msgs
}

const TASKS: BenchTask[] = [
  // 6 条简单高频任务
  { id: 'T01', category: 'simple', prompt: '你好，介绍一下当前目录结构', historyTokens: 0, turns: 1, outputTokensPerTurn: 240 },
  { id: 'T02', category: 'simple', prompt: '加注释：给 formatUsdEstimate 补一行中文 JSDoc', historyTokens: 600, turns: 1, outputTokensPerTurn: 220 },
  { id: 'T03', category: 'simple', prompt: '写 commit 摘要总结本次修改', historyTokens: 900, turns: 1, outputTokensPerTurn: 260 },
  { id: 'T04', category: 'simple', prompt: '翻译这段报错日志成中文', historyTokens: 400, turns: 1, outputTokensPerTurn: 200 },
  { id: 'T05', category: 'simple', prompt: '解释一下为什么这里需要 AbortSignal', historyTokens: 800, turns: 1, outputTokensPerTurn: 320 },
  { id: 'T06', category: 'simple', prompt: '改个错别字：把 README 里的「线程」改成「会话」', historyTokens: 500, turns: 1, outputTokensPerTurn: 180 },
  // 4 条深上下文 30k 热缓存追问（检验缓存亲和护栏）
  { id: 'T07', category: 'warm-cache-followup', prompt: '解释一下刚才改的第 42 行逻辑', historyTokens: 30_000, turns: 1, outputTokensPerTurn: 260, lastModelId: 'gpt-5.4' },
  { id: 'T08', category: 'warm-cache-followup', prompt: '加注释把刚刚新增的接口说明补全', historyTokens: 28_000, turns: 1, outputTokensPerTurn: 240, lastModelId: 'gpt-5.4' },
  { id: 'T09', category: 'warm-cache-followup', prompt: '顺手把上面的常量名也统一一下', historyTokens: 24_000, turns: 1, outputTokensPerTurn: 260, lastModelId: 'claude-fable-5' },
  { id: 'T10', category: 'warm-cache-followup', prompt: '检查刚才那段 patch 有没有漏 import', historyTokens: 26_000, turns: 1, outputTokensPerTurn: 220, lastModelId: 'deepseek-v4.1' },
  // 4 条常规单文件编码任务
  { id: 'T11', category: 'single-file', prompt: '修复 src/pricing.ts 中 group_ratio 为 0 时的边界除零问题并补单测', historyTokens: 2_000, turns: 3, outputTokensPerTurn: 620 },
  { id: 'T12', category: 'single-file', prompt: '在 src/renderer/components/Composer.tsx 增加 Esc 收起快捷键', historyTokens: 2_400, turns: 2, outputTokensPerTurn: 540 },
  { id: 'T13', category: 'single-file', prompt: '给 parseRetryAfterMs 补齐 HTTP-date 解析边界用例', historyTokens: 1_800, turns: 2, outputTokensPerTurn: 480 },
  { id: 'T14', category: 'single-file', prompt: '优化 MarkdownRenderer 代码块复制按钮的反馈状态', historyTokens: 2_200, turns: 2, outputTokensPerTurn: 520 },
  // 2 条带截图视觉任务
  { id: 'T15', category: 'vision', prompt: '看截图排查底部按钮在 960px 窄窗下为什么被裁切', historyTokens: 1_200, hasImage: true, turns: 2, outputTokensPerTurn: 650 },
  { id: 'T16', category: 'vision', prompt: '对照截图修正深色模式下代码块边框对比度', historyTokens: 1_500, hasImage: true, turns: 2, outputTokensPerTurn: 580 },
  // 4 条跨文件复杂架构/重构任务
  { id: 'T17', category: 'complex-refactor', prompt: '重构跨文件上下文压缩状态机与归档折叠方案，涉及 core/compaction、agent-worker、store 与 Timeline 端到端验证', historyTokens: 4_000, turns: 6, outputTokensPerTurn: 900 },
  { id: 'T18', category: 'complex-refactor', prompt: '从零实现多令牌异构大脑路由架构与令牌熔断器，完成缓存亲和与并发边界设计', historyTokens: 3_500, turns: 6, outputTokensPerTurn: 950 },
  { id: 'T19', category: 'complex-refactor', prompt: '迁移附件存储管线并完成端到端安全审计与跨模型降级验证', historyTokens: 4_200, turns: 5, outputTokensPerTurn: 880 },
  { id: 'T20', category: 'complex-refactor', prompt: '完整实现标准 SKILL.md 渐进式披露引擎与关键词匹配防误触系统设计', historyTokens: 3_000, turns: 5, outputTokensPerTurn: 850 },
]

function runBenchmark(): void {
  const catalog = createFallbackPricingCatalog()
  const topo = computeModelPoolTopology(MODELS, catalog)
  const brain = topo.brain!
  const worker = topo.worker!
  const fast = topo.dispatcher!

  let baselineAUsd = 0
  let baselineBUsd = 0
  let baselineBRouterTaxUsd = 0
  let strategyCUsd = 0
  let strategyDUsd = 0
  let strategyDRouterTaxUsd = 0
  let strategyDWarmCacheKept = 0

  for (const task of TASKS) {
    const history = makeSyntheticHistory(task.historyTokens, task.lastModelId)
    const lastAssistant = task.lastModelId
      ? {
          vendor: task.lastModelId.startsWith('claude') ? 'claude' : task.lastModelId.startsWith('gpt') ? 'codex' : 'deepseek',
          modelId: task.lastModelId,
        }
      : undefined
    const attachments = task.hasImage
      ? [{ id: 'img1', kind: 'image' as const, name: 'ui.png', mimeType: 'image/png', sizeBytes: 120_000, diskPath: '/tmp/ui.png', estimatedTokens: 1200 }]
      : undefined

    // Baseline A: 全程锁死顶级大脑 (claude-fable-5)
    baselineAUsd += estimateTurnCostLocal({
      model: brain,
      history,
      draftText: task.prompt,
      draftAttachments: attachments,
      catalog,
      lastAssistantModel: lastAssistant,
      overrideTurns: task.turns,
      overrideOutputTokens: task.outputTokensPerTurn,
    }).taskTotalUsd

    // Baseline B: 每个任务先用主模型分类，假设输出 120 Token
    const topRouterTax = estimateTurnCostLocal({
      model: brain,
      history: [],
      draftText: task.prompt.padEnd(400, ' '),
      catalog,
      overrideTurns: 1,
      overrideOutputTokens: 120,
    }).singleTurnUsd
    baselineBRouterTaxUsd += topRouterTax
    const naiveTarget = task.hasImage
      ? MODELS[1]!
      : task.category === 'simple'
        ? fast
        : task.category === 'complex-refactor'
          ? brain
          : worker
    baselineBUsd +=
      topRouterTax +
      estimateTurnCostLocal({
        model: naiveTarget,
        history,
        draftText: task.prompt,
        draftAttachments: attachments,
        catalog,
        lastAssistantModel: lastAssistant,
        overrideTurns: task.turns,
        overrideOutputTokens: task.outputTokensPerTurn,
      }).taskTotalUsd

    // Strategy C & D: 运行当前 routeTurnLocal
    const routed = routeTurnLocal({
      mode: 'auto',
      models: MODELS,
      catalog,
      history,
      draftText: task.prompt,
      attachments,
      currentModel: brain,
      currentThinking: 'high',
      lastAssistantModel: lastAssistant,
    })

    if (routed.decision.strategy === 'l0-cache-sticky') {
      strategyDWarmCacheKept++
    }

    // 若 L0 未完全确定，计入 1 次 L1 极廉价分类器开销（deepseek-v4.1-flash）
    const l1Tax = routed.confident
      ? 0
      : estimateTurnCostLocal({
          model: fast,
          history: [],
          draftText: task.prompt,
          catalog,
          overrideTurns: 1,
          overrideOutputTokens: 48,
        }).singleTurnUsd

    // Strategy C（无 Architect 分层，复杂任务仍由大脑全程跑完）
    const targetC = routed.decision.useArchitectHandoff ? brain : routed.decision.targetModel
    strategyCUsd +=
      l1Tax +
      estimateTurnCostLocal({
        model: targetC,
        history,
        draftText: task.prompt,
        draftAttachments: attachments,
        catalog,
        lastAssistantModel: lastAssistant,
        overrideTurns: task.turns,
        overrideOutputTokens: task.outputTokensPerTurn,
      }).taskTotalUsd

    // Strategy D（另计一次假定输出 320 Token 的规划，保留与其他方案相同的执行轮数）
    strategyDRouterTaxUsd += l1Tax
    const execCostD = estimateTurnCostLocal({
      model: routed.decision.targetModel,
      history,
      draftText: task.prompt,
      draftAttachments: attachments,
      catalog,
      lastAssistantModel: lastAssistant,
      overrideTurns: task.turns,
      overrideOutputTokens: task.outputTokensPerTurn,
    }).taskTotalUsd

    const architectPlanCost = routed.decision.useArchitectHandoff
      ? estimateTurnCostLocal({
          model: brain,
          history: history.slice(-1),
          draftText: task.prompt,
          catalog,
          overrideTurns: 1,
          overrideOutputTokens: 320,
        }).singleTurnUsd
      : 0

    strategyDUsd += l1Tax + architectPlanCost + execCostD
  }

  // 专项验证：同档异构池（claude-sonnet-4-6 + gpt-5.4）在 gpt-5.4 30k 热缓存下小追问 是否沿用上轮模型
  const midTierPool = MODELS.filter((m) => m.id === 'claude-sonnet-4-6' || m.id === 'gpt-5.4')
  const midStickyRes = routeTurnLocal({
    mode: 'auto',
    models: midTierPool,
    catalog,
    history: makeSyntheticHistory(30_000, 'gpt-5.4'),
    draftText: '顺手检查上面函数的边界空值',
    currentModel: midTierPool[0]!,
    currentThinking: 'medium',
    lastAssistantModel: { vendor: 'codex', modelId: 'gpt-5.4' },
  })

  const pct = (val: number): string => `${(((baselineAUsd - val) / baselineAUsd) * 100).toFixed(1)}%`
  const summary = {
    measurement: 'simulation',
    assumptions: 'Fallback rates, fixed execution turns, successful delegation when planned, no retries or takeover.',
    topology: {
      brain: brain.id,
      worker: worker.id,
      dispatcher: fast.id,
      visionFallback: topo.visionFallback?.id,
    },
    taskCount: TASKS.length,
    warmRoutes: strategyDWarmCacheKept,
    baselineA_allBrainUsd: Number(baselineAUsd.toFixed(4)),
    baselineB_topModelRouterUsd: Number(baselineBUsd.toFixed(4)),
    baselineB_routerTaxUsd: Number(baselineBRouterTaxUsd.toFixed(4)),
    baselineB_routerTaxSharePct: Number(((baselineBRouterTaxUsd / baselineBUsd) * 100).toFixed(2)),
    strategyC_cacheAwareRoutingUsd: Number(strategyCUsd.toFixed(4)),
    strategyC_savingsVsBaselineA: pct(strategyCUsd),
    strategyD_brainArchitectHandoffUsd: Number(strategyDUsd.toFixed(4)),
    strategyD_savingsVsBaselineA: pct(strategyDUsd),
    strategyD_l1RouterTaxUsd: Number(strategyDRouterTaxUsd.toFixed(6)),
    strategyD_l1RouterTaxSharePct: Number(((strategyDRouterTaxUsd / strategyDUsd) * 100).toFixed(3)),
    midTierWarmCacheStickyProtected: midStickyRes.decision.strategy === 'l0-cache-sticky',
  }

  writeFileSync(
    resolve(__dirname, 'e6-smart-routing-report.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    'utf8',
  )

  console.log('=== E6 异构模型路由成本模拟（本地参考价，20 条任务） ===')
  console.log(JSON.stringify(summary, null, 2))
}

runBenchmark()
