/**
 * 易拓·Work v1.1 异构多令牌「大脑-执行者」智能路由引擎（零 Electron/DOM 依赖）
 *
 * 架构原则（Control Plane vs Data Plane）：
 * 1. 多令牌能力拓扑（ModelPoolTopology）：自动从用户全部令牌池与实时 /api/pricing 中推选：
 *    - Brain（顶级大脑：如 Fable 5.x / Opus / GPT-5.4 / Sonnet），负责复杂任务 1 轮极简定盘与失败兜底；
 *    - Dispatcher（反射分流器：池中最廉价快模如 deepseek-v4.1-flash），以 <$0.00005 路由税评估复杂度与思考档位；
 *    - Worker（主力执行手脚：池中性价比最优强编码模型），承担多轮 read / edit / bash 大流量执行。
 * 2. Prompt Cache Affinity（缓存亲和保护）：结合历史 tokens 与当前热缓存模型算总账，避免为省小钱击穿热缓存倒赔钱。
 * 3. Token Circuit Breaker（令牌级熔断器）：单把令牌触发限流/欠费/持续 5xx 时自动冷却摘除，无缝切同档备用令牌。
 * 4. Architect-Editor 分层接力：复杂任务唤醒大脑 1 轮产出 ≤400 tokens 结构化蓝图，再交由 Worker 落地执行。
 */

import {
  estimateTurnCostLocal,
  resolveGroupRatio,
  resolveModelRate,
  selectCheapHelperModel,
  type PricingCatalog,
} from './pricing'
import { streamModel } from './providers'
import {
  estimateMessagesTokens,
  type ActiveModelBinding,
  type AttachmentRef,
  type CanonicalMessage,
  type ModelDescriptor,
  type ModelPoolTopology,
  type ModelTier,
  type RouteDecision,
  type RoutingMode,
  type SkillInvocationRef,
  type ThinkingLevel,
  type TokenPoolEntry,
} from './types'

interface CircuitState {
  failures: number
  openUntil: number
  lastReason: string
}

/** 令牌级熔断器：隔离限流/欠费/故障令牌，并在冷却期结束后半开探测自愈 */
export class TokenCircuitBreaker {
  private readonly states = new Map<string, CircuitState>()
  private readonly nowFn: () => number

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn
  }

  recordSuccess(tokenId: string): void {
    this.states.delete(tokenId)
  }

  recordFailure(tokenId: string, httpStatus: number, message = ''): void {
    const now = this.nowFn()
    const prev = this.states.get(tokenId)
    const failures = (prev?.failures ?? 0) + 1
    const isBillingOrAuth =
      httpStatus === 401 ||
      httpStatus === 402 ||
      httpStatus === 403 ||
      /insufficient_quota|available balance|out of budget|quota exceeded|invalid_api_key/i.test(message)

    // 欠费/鉴权失败直接熔断 5 分钟；429/5xx 连续失败 2 次熔断 60 秒
    const cooldownMs = isBillingOrAuth ? 5 * 60_000 : failures >= 2 ? 60_000 : 0
    this.states.set(tokenId, {
      failures,
      openUntil: cooldownMs > 0 ? now + cooldownMs : 0,
      lastReason: message.slice(0, 120) || `HTTP ${httpStatus}`,
    })
  }

  isOpen(tokenId: string): boolean {
    const st = this.states.get(tokenId)
    if (!st || st.openUntil <= 0) return false
    if (this.nowFn() >= st.openUntil) {
      // 冷却结束进入半开探测
      this.states.delete(tokenId)
      return false
    }
    return true
  }

  getUnhealthyTokenIds(): Set<string> {
    const out = new Set<string>()
    for (const tokenId of this.states.keys()) {
      if (this.isOpen(tokenId)) out.add(tokenId)
    }
    return out
  }
}

/** 评估模型综合编码与推理能力分（越高越适合作为规划「大脑」） */
export function scoreModelCapability(model: ModelDescriptor): number {
  const id = model.id.toLowerCase()
  if (/fable-5\.2|fable-5|opus-5|opus-4\.5|opus-4|claude-opus/.test(id)) return 100
  if (/gpt-5\.4(?!-mini)|codex-5|o3-pro|o3(?!-mini)/.test(id)) return 94
  if (/sonnet-4\.6|sonnet-4\.5|sonnet-4|claude-3-7-sonnet/.test(id)) return 88
  if (/gpt-5\.3|gpt-5(?!-mini)|gpt-4\.1(?!-mini)|o4-mini|codex(?!-spark)/.test(id)) return 84
  if (/deepseek-v4-pro|deepseek-r1|deepseek-v4\.1(?!-flash)/.test(id)) return 76
  if (/claude-3-5-sonnet/.test(id)) return 74
  if (/qwen4-max|kimi-k3|glm-5/.test(id)) return 70
  if (/codex-spark|gpt-5\.4-mini|claude-haiku/.test(id)) return 62
  if (/deepseek-v4(\.1)?-flash|flash|mini|haiku/.test(id)) return 46
  if (model.vendor === 'claude') return 80
  if (model.vendor === 'codex') return 82
  if (model.vendor === 'deepseek') return 68
  return 58
}

/** 计算单模型在所属令牌分组倍率下的折后综合单价（USD / 1M 加权 tokens） */
export function effectiveUnitPrice(model: ModelDescriptor, catalog: PricingCatalog): number {
  const rate = resolveModelRate(catalog, model.id)
  const gr = resolveGroupRatio(catalog, model.tokenGroup)
  if (rate.quotaType === 1) return rate.perCallUsd * 1000 * gr
  return (rate.inputUsdPer1M + rate.outputUsdPer1M * 0.4) * gr
}

export interface TopologyOptions {
  preferredBrainModelId?: string
  preferredBrainTokenId?: string
  preferredHelperModelId?: string
  unhealthyTokenIds?: ReadonlySet<string>
}

/** 从用户多令牌池与实时价格表动态构建「大脑 / 反射分流 / 主力执行 / 视觉兜底」拓扑 */
export function computeModelPoolTopology(
  models: readonly ModelDescriptor[],
  catalog: PricingCatalog,
  options?: TopologyOptions,
): ModelPoolTopology {
  if (models.length === 0) {
    return { isHeterogeneous: false, healthyModelCount: 0 }
  }

  const unhealthy = options?.unhealthyTokenIds
  const healthy = unhealthy && unhealthy.size > 0
    ? models.filter((m) => !unhealthy.has(m.tokenId))
    : [...models]
  // 若全部令牌均在熔断期，放行全集做半开自愈，避免彻底无模型可用
  const pool = healthy.length > 0 ? healthy : [...models]

  // 1. 选定规划「大脑」：优先尊重用户手动指定的默认大脑，否则按能力分降序 + 同能力折后低价优先
  let brain: ModelDescriptor | undefined
  if (options?.preferredBrainModelId) {
    brain =
      pool.find(
        (m) =>
          m.id === options.preferredBrainModelId &&
          (!options.preferredBrainTokenId || m.tokenId === options.preferredBrainTokenId),
      ) ?? pool.find((m) => m.id === options.preferredBrainModelId)
  }
  if (!brain) {
    const byCap = [...pool].sort((a, b) => {
      const capDiff = scoreModelCapability(b) - scoreModelCapability(a)
      if (capDiff !== 0) return capDiff
      return effectiveUnitPrice(a, catalog) - effectiveUnitPrice(b, catalog)
    })
    brain = byCap[0]
  }

  // 2. 选定反射分流器（最便宜快模，用于 L1 轻量分类与简单问答）
  const dispatcher = selectCheapHelperModel(pool, catalog, options?.preferredHelperModelId) ?? pool[0]

  // 3. 选定主力执行者（Worker）：在能力达标（>=62）的编码模型中选性价比最高者（尽量与顶级大脑错开省大钱）
  const codingCandidates = pool.filter((m) => scoreModelCapability(m) >= 62)
  let worker: ModelDescriptor | undefined
  if (codingCandidates.length > 0) {
    const nonBrain = brain ? codingCandidates.filter((m) => m.id !== brain!.id) : codingCandidates
    const workerPool = nonBrain.length > 0 ? nonBrain : codingCandidates
    const ranked = [...workerPool].sort((a, b) => {
      // 性价比 = 折后单价 / 能力权重，倾向 deepseek-v4.1 / gpt-5.4-mini / sonnet 等强执高性价比模型
      const scoreA = effectiveUnitPrice(a, catalog) / Math.pow(scoreModelCapability(a) / 60, 2)
      const scoreB = effectiveUnitPrice(b, catalog) / Math.pow(scoreModelCapability(b) / 60, 2)
      return scoreA - scoreB
    })
    worker = ranked[0]
  } else {
    worker = dispatcher ?? brain
  }

  // 4. 选定视觉兜底模型
  const visionModels = pool.filter((m) => m.supportsVision)
  const visionFallback = visionModels.sort((a, b) => {
    const capDiff = scoreModelCapability(b) - scoreModelCapability(a)
    if (capDiff !== 0) return capDiff
    return effectiveUnitPrice(a, catalog) - effectiveUnitPrice(b, catalog)
  })[0]

  const prices = pool.map((m) => effectiveUnitPrice(m, catalog))
  const minPrice = Math.min(...prices)
  const maxPrice = Math.max(...prices)
  const uniqueIds = new Set(pool.map((m) => m.id))
  const isHeterogeneous = uniqueIds.size >= 2 && (maxPrice > minPrice * 1.15 || brain?.id !== dispatcher?.id)

  return {
    brain,
    dispatcher,
    worker,
    visionFallback,
    isHeterogeneous,
    healthyModelCount: healthy.length,
  }
}

export interface RouteTurnInput {
  mode: RoutingMode
  models: readonly ModelDescriptor[]
  catalog: PricingCatalog
  history: readonly CanonicalMessage[]
  draftText: string
  attachments?: readonly AttachmentRef[]
  invokedSkills?: readonly SkillInvocationRef[]
  /** 用户当前在 Composer 选中的模型与思考档位 */
  currentModel: ModelDescriptor
  currentThinking: ThinkingLevel
  /** 上一轮实际回答的模型（用于 Prompt Cache Affinity 计算） */
  lastAssistantModel?: { vendor: string; modelId: string; tokenId?: string }
  preferredBrainModelId?: string
  preferredBrainTokenId?: string
  preferredHelperModelId?: string
  unhealthyTokenIds?: ReadonlySet<string>
  /** L1 极廉价分类器可选调用依赖（不传则仅走 0ms L0 本地规则） */
  dispatcherToken?: TokenPoolEntry
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

const HEAVY_COMMANDS = new Set(['architect', 'poteto', 'interrogate', 'blast-radius', 'sharpen'])
const SIMPLE_TASK_RE =
  /^(?:你好|hi|hello|谢谢|解释一下|什么是|翻译|加注释|写注释|写\s*commit|总结改动|润色|去\s*ai\s*味|改个错别字|重命名|格式化)/i
const COMPLEX_TASK_RE =
  /重构|架构|迁移|跨文件|多文件|状态机|并发|死锁|性能优化|安全审计|从零实现|完整实现|端到端|系统设计|refactor|architect|migrate|concurrency|redesign|end-to-end/i

function computeSavingsPct(
  target: ModelDescriptor,
  brain: ModelDescriptor | undefined,
  history: readonly CanonicalMessage[],
  draftText: string,
  catalog: PricingCatalog,
  lastAssistantModel?: { vendor: string; modelId: string },
  useArchitectHandoff = false,
): number | undefined {
  if (!brain || (brain.id === target.id && brain.tokenId === target.tokenId)) return undefined
  const brainEst = estimateTurnCostLocal({
    model: brain,
    history,
    draftText,
    catalog,
    lastAssistantModel,
    overrideTurns: useArchitectHandoff ? 4 : 2,
  })
  if (brainEst.taskTotalUsd <= 0) return undefined

  let targetTotal = estimateTurnCostLocal({
    model: target,
    history,
    draftText,
    catalog,
    lastAssistantModel,
    overrideTurns: useArchitectHandoff ? 3 : 2,
  }).taskTotalUsd

  if (useArchitectHandoff) {
    // 叠加 1 轮极简大脑定盘开销（精炼上下文 + ≤400 output tokens）
    const planCost = estimateTurnCostLocal({
      model: brain,
      history: history.slice(-4),
      draftText,
      catalog,
      overrideOutputTokens: 320,
      overrideTurns: 1,
    }).singleTurnUsd
    targetTotal += planCost
  }

  if (targetTotal >= brainEst.taskTotalUsd) return 0
  return Math.max(1, Math.min(98, Math.round(((brainEst.taskTotalUsd - targetTotal) / brainEst.taskTotalUsd) * 100)))
}

/** 评估是否应因 Prompt Cache Affinity 粘性留在上一轮热缓存模型，避免切模型冷重传倒赔钱 */
function shouldStickToWarmCache(options: {
  candidate: ModelDescriptor
  warmModel: ModelDescriptor | undefined
  history: readonly CanonicalMessage[]
  draftText: string
  catalog: PricingCatalog
  estimatedFutureTurns: number
}): boolean {
  const { candidate, warmModel, history, draftText, catalog, estimatedFutureTurns } = options
  if (!warmModel) return false
  if (warmModel.id === candidate.id && warmModel.vendor === candidate.vendor) return false

  const historyTokens = estimateMessagesTokens(history)
  // 历史不足 4,000 tokens 时冷缓存重传税极微，无需粘性束缚
  if (historyTokens < 4_000) return false

  const stayCost = estimateTurnCostLocal({
    model: warmModel,
    history,
    draftText,
    catalog,
    lastAssistantModel: { vendor: warmModel.vendor, modelId: warmModel.id },
    overrideTurns: estimatedFutureTurns,
  }).taskTotalUsd

  const switchCost = estimateTurnCostLocal({
    model: candidate,
    history,
    draftText,
    catalog,
    lastAssistantModel: { vendor: warmModel.vendor, modelId: warmModel.id },
    overrideTurns: estimatedFutureTurns,
  }).taskTotalUsd

  // 若切换方案没有明显省出 12% 以上，则粘性留在当前热缓存模型
  return switchCost >= stayCost * 0.88
}

/** L0 确定性本地路由（0ms、$0）：处理手动锁模、单模型退化、视觉硬约束、重型命令与热缓存亲和 */
export function routeTurnLocal(input: RouteTurnInput): {
  decision: RouteDecision
  confident: boolean
  topology: ModelPoolTopology
} {
  const topology = computeModelPoolTopology(input.models, input.catalog, {
    preferredBrainModelId: input.preferredBrainModelId,
    preferredBrainTokenId: input.preferredBrainTokenId,
    preferredHelperModelId: input.preferredHelperModelId,
    unhealthyTokenIds: input.unhealthyTokenIds,
  })

  // 1. 手动锁定模式
  if (input.mode === 'manual') {
    return {
      confident: true,
      topology,
      decision: {
        mode: 'manual',
        targetModel: input.currentModel,
        targetThinking: input.currentThinking,
        tier: input.currentModel.id === topology.brain?.id ? 'brain' : 'worker',
        strategy: 'manual',
        reason: '手动锁定模型',
        useArchitectHandoff: false,
      },
    }
  }

  // 2. 单模型或同质令牌池：优雅退化不打扰
  if (!topology.isHeterogeneous || !topology.brain) {
    return {
      confident: true,
      topology,
      decision: {
        mode: input.mode,
        targetModel: topology.brain ?? input.currentModel,
        targetThinking: input.currentThinking,
        tier: 'worker',
        strategy: 'l0-single-pool',
        reason: '单模型直连',
        useArchitectHandoff: false,
      },
    }
  }

  const brain = topology.brain
  const worker = topology.worker ?? brain
  const fast = topology.dispatcher ?? worker
  const hasImage = (input.attachments ?? []).some((a) => a.kind === 'image')
  const trimmed = input.draftText.trim()
  const warmModel = input.lastAssistantModel
    ? input.models.find(
        (m) =>
          m.id === input.lastAssistantModel!.modelId &&
          (!input.lastAssistantModel!.tokenId || m.tokenId === input.lastAssistantModel!.tokenId),
      ) ?? input.models.find((m) => m.id === input.lastAssistantModel!.modelId)
    : undefined

  // 3. 硬约束：带图片附件必须路由到视觉模型
  if (hasImage) {
    const visionTarget =
      (input.mode === 'brain-collab' && brain.supportsVision ? brain : undefined) ??
      (worker.supportsVision ? worker : undefined) ??
      topology.visionFallback ??
      input.currentModel
    return {
      confident: true,
      topology,
      decision: {
        mode: input.mode,
        targetModel: visionTarget,
        targetThinking: 'medium',
        tier: visionTarget.id === brain.id ? 'brain' : 'worker',
        strategy: 'l0-vision',
        reason: '视觉任务路由',
        estimatedSavingsPct: computeSavingsPct(
          visionTarget,
          brain,
          input.history,
          trimmed,
          input.catalog,
          input.lastAssistantModel,
        ),
        useArchitectHandoff: false,
        architectModel: brain,
      },
    }
  }

  // 4. 显式「大脑协作模式」：只要不是极短打招呼，就走「大脑 1 轮极简定盘 → 执行者落地」
  if (input.mode === 'brain-collab') {
    const isTrivial = trimmed.length <= 24 && SIMPLE_TASK_RE.test(trimmed)
    if (isTrivial) {
      return {
        confident: true,
        topology,
        decision: {
          mode: 'brain-collab',
          targetModel: fast,
          targetThinking: 'off',
          tier: 'fast',
          strategy: 'l0-simple',
          reason: '极简快问直出',
          estimatedSavingsPct: computeSavingsPct(fast, brain, input.history, trimmed, input.catalog, input.lastAssistantModel),
          useArchitectHandoff: false,
          architectModel: brain,
        },
      }
    }
    const canSplit = worker.id !== brain.id
    return {
      confident: true,
      topology,
      decision: {
        mode: 'brain-collab',
        targetModel: canSplit ? worker : brain,
        targetThinking: 'high',
        tier: canSplit ? 'worker' : 'brain',
        strategy: 'brain-architect',
        reason: canSplit ? '大脑定盘 · 执行落地' : '大脑全程执行',
        estimatedSavingsPct: canSplit
          ? computeSavingsPct(worker, brain, input.history, trimmed, input.catalog, input.lastAssistantModel, true)
          : undefined,
        useArchitectHandoff: canSplit,
        architectModel: brain,
      },
    }
  }

  // 5. 自动路由 L0：显式挂载重型 Pstack 工程命令（如 /architect、/poteto、/interrogate）
  const hasHeavyCommand = (input.invokedSkills ?? []).some((s) => HEAVY_COMMANDS.has(s.command.toLowerCase()))
  if (hasHeavyCommand) {
    const canSplit = worker.id !== brain.id && !/sharpen|interrogate/i.test(input.invokedSkills?.[0]?.command ?? '')
    return {
      confident: true,
      topology,
      decision: {
        mode: 'auto',
        targetModel: canSplit ? worker : brain,
        targetThinking: 'high',
        tier: canSplit ? 'worker' : 'brain',
        strategy: canSplit ? 'brain-architect' : 'l0-skill',
        reason: canSplit ? '重型任务 · 大脑定盘' : '深度分析 · 大脑直出',
        estimatedSavingsPct: canSplit
          ? computeSavingsPct(worker, brain, input.history, trimmed, input.catalog, input.lastAssistantModel, true)
          : undefined,
        useArchitectHandoff: canSplit,
        architectModel: brain,
      },
    }
  }

  // 6. 自动路由 L0：明显简单短提问 -> T1 极速低价（若深上下文热缓存算账不划算，自动粘性保留）
  const looksSimple = trimmed.length > 0 && trimmed.length <= 64 && SIMPLE_TASK_RE.test(trimmed) && !COMPLEX_TASK_RE.test(trimmed)
  if (looksSimple) {
    if (
      shouldStickToWarmCache({
        candidate: fast,
        warmModel,
        history: input.history,
        draftText: trimmed,
        catalog: input.catalog,
        estimatedFutureTurns: 1,
      })
    ) {
      return {
        confident: true,
        topology,
        decision: {
          mode: 'auto',
          targetModel: warmModel!,
          targetThinking: 'off',
          tier: warmModel!.id === brain.id ? 'brain' : 'worker',
          strategy: 'l0-cache-sticky',
          reason: '热缓存续聊免重传',
          useArchitectHandoff: false,
          architectModel: brain,
        },
      }
    }
    return {
      confident: true,
      topology,
      decision: {
        mode: 'auto',
        targetModel: fast,
        targetThinking: 'off',
        tier: 'fast',
        strategy: 'l0-simple',
        reason: '轻量任务 · 极速省流',
        estimatedSavingsPct: computeSavingsPct(fast, brain, input.history, trimmed, input.catalog, input.lastAssistantModel),
        useArchitectHandoff: false,
        architectModel: brain,
      },
    }
  }

  // 7. 自动路由 L0：明显高复杂度多文件/架构任务 -> 大脑定盘 + Worker 执行落地
  const looksComplex = COMPLEX_TASK_RE.test(trimmed) || trimmed.length >= 220
  if (looksComplex) {
    const canSplit = worker.id !== brain.id
    return {
      confident: true,
      topology,
      decision: {
        mode: 'auto',
        targetModel: canSplit ? worker : brain,
        targetThinking: 'high',
        tier: canSplit ? 'worker' : 'brain',
        strategy: 'brain-architect',
        reason: canSplit ? '复杂任务 · 大脑定盘' : '复杂任务 · 大脑执笔',
        estimatedSavingsPct: canSplit
          ? computeSavingsPct(worker, brain, input.history, trimmed, input.catalog, input.lastAssistantModel, true)
          : undefined,
        useArchitectHandoff: canSplit,
        architectModel: brain,
      },
    }
  }

  // 8. 中间灰区：检查热缓存粘性，否则交给 Worker（并在可用时由 L1 便宜分类器细化）
  if (
    shouldStickToWarmCache({
      candidate: worker,
      warmModel,
      history: input.history,
      draftText: trimmed,
      catalog: input.catalog,
      estimatedFutureTurns: 2,
    })
  ) {
    return {
      confident: true,
      topology,
      decision: {
        mode: 'auto',
        targetModel: warmModel!,
        targetThinking: 'medium',
        tier: warmModel!.id === brain.id ? 'brain' : 'worker',
        strategy: 'l0-cache-sticky',
        reason: '热缓存续聊免重传',
        useArchitectHandoff: false,
        architectModel: brain,
      },
    }
  }

  return {
    confident: false,
    topology,
    decision: {
      mode: 'auto',
      targetModel: worker,
      targetThinking: 'medium',
      tier: 'worker',
      strategy: 'l1-classified',
      reason: '主力模型高性价比执行',
      estimatedSavingsPct: computeSavingsPct(worker, brain, input.history, trimmed, input.catalog, input.lastAssistantModel),
      useArchitectHandoff: false,
      architectModel: brain,
    },
  }
}

/** 完整智能路由入口：L0 确定性规则优先，灰区按需调用池中最便宜快模做 L1 极微成本分类 */
export async function routeTurnSmart(input: RouteTurnInput): Promise<RouteDecision> {
  const local = routeTurnLocal(input)
  if (local.confident || !input.dispatcherToken || !local.topology.dispatcher || !local.topology.brain) {
    return local.decision
  }

  const brain = local.topology.brain
  const worker = local.topology.worker ?? brain
  const fast = local.topology.dispatcher

  try {
    const out = await streamModel({
      binding: {
        model: fast,
        token: input.dispatcherToken,
        thinkingLevel: 'off',
      },
      messages: [
        {
          role: 'system',
          content:
            '你是极简任务路由器，仅输出单行 JSON，禁止任何额外解释：{"complexity":1-5,"thinking":"off"|"low"|"medium"|"high","needBrainPlan":boolean,"reason":"8字以内中文"}。规则：1-2 为简单问答/单行改写，3 为常规单文件编码/修 bug，4-5 为跨文件重构/复杂排查/架构设计（仅 4-5 设 needBrainPlan=true）。',
          timestamp: Date.now(),
        },
        {
          role: 'user',
          content: `历史轮数：${input.history.length}；用户任务：${input.draftText.slice(0, 500)}`,
          timestamp: Date.now(),
        },
      ],
      tools: [],
      enablePromptCache: false,
      fetchImpl: input.fetchImpl,
      signal: input.signal,
    })

    const raw = out.message.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()
    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) return local.decision

    const parsed = JSON.parse(match[0]) as {
      complexity?: number
      thinking?: ThinkingLevel
      needBrainPlan?: boolean
      reason?: string
    }
    const complexity = Math.max(1, Math.min(5, Math.round(Number(parsed.complexity) || 3)))
    const thinking: ThinkingLevel =
      parsed.thinking === 'off' ||
      parsed.thinking === 'low' ||
      parsed.thinking === 'medium' ||
      parsed.thinking === 'high'
        ? parsed.thinking
        : complexity <= 2
          ? 'off'
          : complexity === 3
            ? 'medium'
            : 'high'
    const shortReason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason.trim().slice(0, 12)
      : undefined

    const dispRate = resolveModelRate(input.catalog, fast.id)
    const dispGr = resolveGroupRatio(input.catalog, fast.tokenGroup)
    const dispatcherCostUsd = Number(
      (((out.message.usage.inputTokens * dispRate.inputUsdPer1M +
        out.message.usage.outputTokens * dispRate.outputUsdPer1M) /
        1_000_000) *
        dispGr).toFixed(6),
    )

    let target: ModelDescriptor = worker
    let tier: ModelTier = 'worker'
    let useArchitectHandoff = false
    let strategy: RouteDecision['strategy'] = 'l1-classified'
    let reason = shortReason || '主力模型执行'

    if (complexity <= 2) {
      target = fast
      tier = 'fast'
      reason = shortReason || '轻量快模直出'
    } else if (complexity >= 4 || parsed.needBrainPlan) {
      const canSplit = worker.id !== brain.id
      target = canSplit ? worker : brain
      tier = canSplit ? 'worker' : 'brain'
      useArchitectHandoff = canSplit
      strategy = 'brain-architect'
      reason = canSplit ? `${shortReason || '复杂任务'} · 大脑定盘` : `${shortReason || '复杂任务'} · 大脑执笔`
    }

    // 二次校验 Prompt Cache Affinity：若目标切换不划算，退回当前热缓存模型
    const warmModel = input.lastAssistantModel
      ? input.models.find((m) => m.id === input.lastAssistantModel!.modelId)
      : undefined
    if (
      !useArchitectHandoff &&
      shouldStickToWarmCache({
        candidate: target,
        warmModel,
        history: input.history,
        draftText: input.draftText,
        catalog: input.catalog,
        estimatedFutureTurns: complexity <= 2 ? 1 : 2,
      })
    ) {
      return {
        mode: input.mode,
        targetModel: warmModel!,
        targetThinking: thinking,
        tier: warmModel!.id === brain.id ? 'brain' : 'worker',
        strategy: 'l0-cache-sticky',
        reason: '热缓存续聊免重传',
        useArchitectHandoff: false,
        architectModel: brain,
        dispatcherCostUsd,
      }
    }

    return {
      mode: input.mode,
      targetModel: target,
      targetThinking: thinking,
      tier,
      strategy,
      reason,
      estimatedSavingsPct: computeSavingsPct(
        target,
        brain,
        input.history,
        input.draftText,
        input.catalog,
        input.lastAssistantModel,
        useArchitectHandoff,
      ),
      useArchitectHandoff,
      architectModel: brain,
      dispatcherCostUsd,
    }
  } catch {
    return local.decision
  }
}

/** 唤醒大脑模型执行 1 轮极简架构定盘（零工具、严格 ≤400 tokens 结构化蓝图），交由执行模型落地 */
export async function generateArchitectPlan(options: {
  architectBinding: ActiveModelBinding
  userText: string
  workingMemoryBlock?: string
  recentContextPreview?: string
  cwd: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<{ plan: string; usage: { inputTokens: number; outputTokens: number; totalTokens: number } } | null> {
  const contextParts: string[] = [`工作区：${options.cwd}`]
  if (options.workingMemoryBlock?.trim()) {
    contextParts.push(options.workingMemoryBlock.trim())
  }
  if (options.recentContextPreview?.trim()) {
    contextParts.push(`近期上下文摘要：\n${options.recentContextPreview.trim().slice(0, 1800)}`)
  }
  contextParts.push(`本轮任务：\n${options.userText}`)

  try {
    const out = await streamModel({
      binding: {
        ...options.architectBinding,
        // 大脑定盘使用克制中档推理，兼顾架构质量与首字延迟
        thinkingLevel: options.architectBinding.thinkingLevel === 'off' ? 'medium' : options.architectBinding.thinkingLevel,
      },
      messages: [
        {
          role: 'system',
          content:
            '你是编码工作台的「规划大脑（Architect）」。你只做 1 轮极简定盘，把清晰蓝图交给下游执行模型去读写文件和跑测试。严格控制在 300 字以内，只输出四项：1) 目标与最小改动边界；2) 涉及文件路径与核心契约；3) 易踩边界坑；4) 验收命令。不要写完整代码，不要客套。',
          timestamp: Date.now(),
        },
        {
          role: 'user',
          content: contextParts.join('\n\n'),
          timestamp: Date.now(),
        },
      ],
      tools: [],
      enablePromptCache: false,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    })

    if (out.message.stopReason === 'error' || out.message.stopReason === 'aborted') {
      return null
    }
    const plan = out.message.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()
    if (!plan) return null

    return {
      plan,
      usage: {
        inputTokens: out.message.usage.inputTokens,
        outputTokens: out.message.usage.outputTokens,
        totalTokens: out.message.usage.totalTokens,
      },
    }
  } catch {
    return null
  }
}
