/**
 * 易拓实时定价拉取、单次成本预估引擎与便宜辅助模型路由
 *
 * 严格依据 apiyituo/model/pricing.go 与 common/constants.go（QuotaPerUnit = 500,000 -> 基础倍率 1.0 = $2 / 1M input tokens）：
 * - 输入单价（USD / 1M tokens）= model_ratio * 2 * group_ratio
 * - 缓存读单价（USD / 1M tokens）= model_ratio * 2 * (cache_ratio ?? 0.1) * group_ratio
 * - 输出单价（USD / 1M tokens）= model_ratio * 2 * completion_ratio * group_ratio
 * - 按次计费模型（quota_type === 1）= model_price * group_ratio USD/次
 *
 * 同时支持使用客户自己令牌池里的便宜模型（优先 deepseek-v4.1-flash / deepseek-v4-flash / gpt-5.4-mini）
 * 做任务复杂度与输出 token 精估、以及后台低成本压缩/记忆提炼。
 */

import { streamModel } from './providers'
import {
  estimateAttachmentTokens,
  estimateMessagesTokens,
  estimateTextTokens,
  type ActiveModelBinding,
  type AttachmentRef,
  type CanonicalMessage,
  type ModelDescriptor,
  type TokenPoolEntry,
} from './types'

export interface ModelPriceRate {
  modelId: string
  /** 0 = 按 token 计费，1 = 按次计费 */
  quotaType: 0 | 1
  /** USD / 1M input tokens（未乘分组倍率） */
  inputUsdPer1M: number
  /** USD / 1M cached input tokens（未乘分组倍率） */
  cacheReadUsdPer1M: number
  /** USD / 1M output tokens（未乘分组倍率） */
  outputUsdPer1M: number
  /** 按次计费时的单次价格（USD） */
  perCallUsd: number
  /** 是否来自易拓线上 /api/pricing 实时表 */
  source: 'live-pricing' | 'fallback-table'
}

export interface PricingCatalog {
  ratesByModel: Record<string, ModelPriceRate>
  groupRatios: Record<string, number>
  fetchedAt: string
  source: 'live-pricing' | 'fallback-table'
}

export interface TurnCostEstimate {
  modelId: string
  tokenLabel: string
  groupRatio: number
  isColdCache: boolean
  estimatedInputTokens: number
  estimatedCachedTokens: number
  estimatedOutputTokens: number
  estimatedTurns: number
  /** 本次（单次调用）预估费用（USD） */
  singleTurnUsd: number
  /** 整个请求含工具循环预估费用（USD） */
  taskTotalUsd: number
  /** 同等上下文切到推荐便宜模型（如 deepseek-v4.1-flash）的单次预估费用（USD） */
  cheapAlternative?: {
    tokenId: string
    modelId: string
    tokenLabel: string
    singleTurnUsd: number
  }
  /** 估算来源：local-instant（零费用即时计算）或 cheap-model-refined（用便宜模型精估） */
  estimator: 'local-instant' | 'cheap-model-refined'
  estimatorModelId?: string
  estimatorCostUsd?: number
  priceSource: 'live-pricing' | 'fallback-table'
  reason?: string
}

/** 离线或接口暂不可用时的保守参考费率表（USD / 1M tokens） */
const FALLBACK_RATES: Array<{ pattern: RegExp; input: number; cache: number; output: number }> = [
  { pattern: /deepseek-v4(\.1)?-flash/i, input: 0.14, cache: 0.02, output: 0.28 },
  { pattern: /deepseek-v4\.1/i, input: 0.28, cache: 0.03, output: 0.84 },
  { pattern: /deepseek-v4-pro/i, input: 0.55, cache: 0.07, output: 1.65 },
  { pattern: /deepseek/i, input: 0.27, cache: 0.07, output: 1.1 },
  { pattern: /gpt-5\.4-mini|gpt-5\.3-codex-spark/i, input: 0.4, cache: 0.04, output: 1.6 },
  { pattern: /gpt-5|codex/i, input: 2.5, cache: 0.25, output: 10.0 },
  { pattern: /claude-haiku/i, input: 0.8, cache: 0.08, output: 4.0 },
  { pattern: /claude-fable|claude-opus/i, input: 15.0, cache: 1.5, output: 75.0 },
  { pattern: /claude-sonnet|claude/i, input: 3.0, cache: 0.3, output: 15.0 },
]

export function fallbackRateForModel(modelId: string): ModelPriceRate {
  for (const row of FALLBACK_RATES) {
    if (row.pattern.test(modelId)) {
      return {
        modelId,
        quotaType: 0,
        inputUsdPer1M: row.input,
        cacheReadUsdPer1M: row.cache,
        outputUsdPer1M: row.output,
        perCallUsd: 0,
        source: 'fallback-table',
      }
    }
  }
  return {
    modelId,
    quotaType: 0,
    inputUsdPer1M: 1.0,
    cacheReadUsdPer1M: 0.1,
    outputUsdPer1M: 4.0,
    perCallUsd: 0,
    source: 'fallback-table',
  }
}

export function createFallbackPricingCatalog(): PricingCatalog {
  return {
    ratesByModel: {},
    groupRatios: { default: 1 },
    fetchedAt: new Date().toISOString(),
    source: 'fallback-table',
  }
}

interface RawYituoPricingRow {
  model_name?: string
  quota_type?: number
  model_ratio?: number
  model_price?: number
  completion_ratio?: number
  cache_ratio?: number | null
}

/** 从易拓网关拉取官方实时模型定价与分组折扣倍率（GET /api/pricing） */
export async function fetchYituoPricingCatalog(
  origin: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PricingCatalog> {
  const cleanOrigin = origin.replace(/\/+$/, '').replace(/\/v1$/, '')
  try {
    const resp = await fetchImpl(`${cleanOrigin}/api/pricing`, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { Accept: 'application/json' },
    })
    if (!resp.ok) return createFallbackPricingCatalog()
    const json = (await resp.json()) as {
      success?: boolean
      data?: RawYituoPricingRow[]
      group_ratio?: Record<string, number>
    }
    if (!json?.success || !Array.isArray(json.data)) {
      return createFallbackPricingCatalog()
    }
    const ratesByModel: Record<string, ModelPriceRate> = {}
    for (const row of json.data) {
      if (!row?.model_name) continue
      const quotaType = row.quota_type === 1 ? 1 : 0
      const modelRatio = Number(row.model_ratio ?? 0)
      const completionRatio = Number(row.completion_ratio ?? 1) || 1
      const cacheRatio =
        typeof row.cache_ratio === 'number' && Number.isFinite(row.cache_ratio)
          ? row.cache_ratio
          : 0.1
      const inputUsdPer1M = Math.max(0, modelRatio * 2)
      ratesByModel[row.model_name] = {
        modelId: row.model_name,
        quotaType,
        inputUsdPer1M,
        cacheReadUsdPer1M: inputUsdPer1M * cacheRatio,
        outputUsdPer1M: inputUsdPer1M * completionRatio,
        perCallUsd: Math.max(0, Number(row.model_price ?? 0)),
        source: 'live-pricing',
      }
    }
    return {
      ratesByModel,
      groupRatios: json.group_ratio && typeof json.group_ratio === 'object' ? json.group_ratio : { default: 1 },
      fetchedAt: new Date().toISOString(),
      source: 'live-pricing',
    }
  } catch {
    return createFallbackPricingCatalog()
  }
}

export function resolveModelRate(catalog: PricingCatalog, modelId: string): ModelPriceRate {
  return catalog.ratesByModel[modelId] ?? fallbackRateForModel(modelId)
}

export function resolveGroupRatio(catalog: PricingCatalog, group: string): number {
  const ratio = catalog.groupRatios[group]
  return typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? ratio : 1
}

/** 计算单模型在所属令牌分组倍率下的折后综合单价（USD / 1M 加权 tokens） */
export function effectiveUnitPrice(model: ModelDescriptor, catalog: PricingCatalog): number {
  const rate = resolveModelRate(catalog, model.id)
  const gr = resolveGroupRatio(catalog, model.tokenGroup)
  if (rate.quotaType === 1) return rate.perCallUsd * 1000 * gr
  return (rate.inputUsdPer1M + rate.outputUsdPer1M * 0.4) * gr
}

// 用户指定优先。自动选择先比较折后价，同价时优先常用快模。
export function selectCheapHelperModel(
  models: readonly ModelDescriptor[],
  catalog: PricingCatalog,
  preferredModelId?: string,
  preferredTokenId?: string,
): ModelDescriptor | undefined {
  if (preferredModelId && preferredTokenId) {
    return models.find(m => m.id === preferredModelId && m.tokenId === preferredTokenId)
  }
  if (models.length === 0) return undefined
  const ranked = [...models].sort((a, b) => effectiveUnitPrice(a, catalog) - effectiveUnitPrice(b, catalog))
  if (preferredModelId) {
    const exact = ranked.find(m => m.id === preferredModelId)
    if (exact) return exact
  }

  const best = effectiveUnitPrice(ranked[0]!, catalog)
  const tied = ranked.filter(m => effectiveUnitPrice(m, catalog) === best)
  const preferredPatterns = [
    /^deepseek-v4\.1-?flash$/i,
    /^deepseek-v4-flash$/i,
    /^deepseek-v4-flash-none$/i,
    /deepseek.*flash/i,
    /^gpt-5\.4-mini$/i,
    /codex-spark/i,
    /claude-haiku/i,
    /^deepseek-v4\.1$/i,
  ]
  for (const pat of preferredPatterns) {
    const matched = tied.find(m => pat.test(m.id))
    if (matched) return matched
  }

  return ranked[0]
}

function calcTurnUsd(
  rate: ModelPriceRate,
  groupRatio: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): number {
  if (rate.quotaType === 1) {
    return Number((rate.perCallUsd * groupRatio).toFixed(6))
  }
  const usd =
    ((uncachedInputTokens * rate.inputUsdPer1M +
      cachedInputTokens * rate.cacheReadUsdPer1M +
      outputTokens * rate.outputUsdPer1M) /
      1_000_000) *
    groupRatio
  return Number(Math.max(0, usd).toFixed(6))
}

/** 启发式本地即时单次成本预估（0ms、零费用，随输入与切模型实时刷新） */
export function estimateTurnCostLocal(options: {
  model: ModelDescriptor
  history: readonly CanonicalMessage[]
  draftText: string
  draftAttachments?: readonly AttachmentRef[]
  catalog: PricingCatalog
  /** 上一轮实际回答的模型（用于精准判断冷/热缓存） */
  lastAssistantModel?: { vendor: string; modelId: string; tokenId?: string }
  allModels?: readonly ModelDescriptor[]
  /** 本轮挂载命令/Skill 带来的按需系统上下文增量 tokens */
  extraSystemTokens?: number
  overrideOutputTokens?: number
  overrideTurns?: number
}): TurnCostEstimate {
  const { model, history, draftText, catalog } = options
  const rate = resolveModelRate(catalog, model.id)
  const groupRatio = resolveGroupRatio(catalog, model.tokenGroup)

  const historyTokens = estimateMessagesTokens(history)
  const systemAndToolsOverhead = 850 + Math.max(0, Math.round(options.extraSystemTokens ?? 0))
  const draftTokens = estimateTextTokens(draftText)
  const attachmentTokens = (options.draftAttachments ?? []).reduce(
    (sum, att) => sum + estimateAttachmentTokens(att),
    0,
  )
  const totalInput = systemAndToolsOverhead + historyTokens + draftTokens + attachmentTokens

  // 若历史非空且与上一棒不是同一模型，则是冷缓存重传；否则同模型续聊按 70% 前缀热缓存估算
  const isColdCache =
    history.length > 0 &&
    Boolean(options.lastAssistantModel) &&
    (options.lastAssistantModel!.vendor !== model.vendor || options.lastAssistantModel!.modelId !== model.id ||
      Boolean(options.lastAssistantModel!.tokenId && options.lastAssistantModel!.tokenId !== model.tokenId))

  const cachedTokens = options.lastAssistantModel && !isColdCache && historyTokens > 300 ? Math.floor((systemAndToolsOverhead + historyTokens) * 0.7) : 0
  const uncachedInputTokens = Math.max(0, totalInput - cachedTokens)

  // 根据输入复杂度启发式估算输出 token 与预计工具轮数
  const isComplex = /重构|迁移|实现|修复|排查|测试|refactor|fix|implement|debug/i.test(draftText) || draftText.length > 160
  const estimatedOutputTokens = options.overrideOutputTokens ?? (isComplex ? 950 : 420)
  const estimatedTurns = options.overrideTurns ?? (isComplex ? 3 : 1)

  const singleTurnUsd = calcTurnUsd(rate, groupRatio, uncachedInputTokens, cachedTokens, estimatedOutputTokens)
  const followTurnUsd = calcTurnUsd(
    rate,
    groupRatio,
    Math.floor(totalInput * 0.25) + 400,
    Math.floor(totalInput * 0.75),
    Math.floor(estimatedOutputTokens * 0.8),
  )
  const taskTotalUsd = Number((singleTurnUsd + Math.max(0, estimatedTurns - 1) * followTurnUsd).toFixed(6))

  let cheapAlternative: TurnCostEstimate['cheapAlternative']
  if (options.allModels && options.allModels.length > 1) {
    const cheap = selectCheapHelperModel(options.allModels, catalog)
    if (cheap && cheap.id !== model.id) {
      const cheapRate = resolveModelRate(catalog, cheap.id)
      const cheapGroupRatio = resolveGroupRatio(catalog, cheap.tokenGroup)
      const cheapUsd = calcTurnUsd(cheapRate, cheapGroupRatio, totalInput, 0, estimatedOutputTokens)
      if (cheapUsd < singleTurnUsd) {
        cheapAlternative = {
          tokenId: cheap.tokenId,
          modelId: cheap.id,
          tokenLabel: cheap.tokenLabel,
          singleTurnUsd: cheapUsd,
        }
      }
    }
  }

  return {
    modelId: model.id,
    tokenLabel: model.tokenLabel,
    groupRatio,
    isColdCache,
    estimatedInputTokens: totalInput,
    estimatedCachedTokens: cachedTokens,
    estimatedOutputTokens,
    estimatedTurns,
    singleTurnUsd,
    taskTotalUsd,
    cheapAlternative,
    estimator: 'local-instant',
    priceSource: rate.source === 'live-pricing' && Number.isFinite(catalog.groupRatios[model.tokenGroup]) &&
      catalog.groupRatios[model.tokenGroup]! > 0 ? 'live-pricing' : 'fallback-table',
  }
}

/**
 * 使用客户自己令牌池里的便宜模型（如 deepseek-v4.1-flash）进行单次任务复杂度与成本精估。
 * 只消耗极少量 token（典型费用 < $0.0001），返回更准确的输出长度与多轮工具调用预估。
 */
export async function refineTurnCostWithCheapModel(options: {
  targetModel: ModelDescriptor
  helperModel: ModelDescriptor
  helperToken: TokenPoolEntry
  history: readonly CanonicalMessage[]
  draftText: string
  draftAttachments?: readonly AttachmentRef[]
  catalog: PricingCatalog
  lastAssistantModel?: { vendor: string; modelId: string; tokenId?: string }
  allModels?: readonly ModelDescriptor[]
  extraSystemTokens?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<TurnCostEstimate> {
  const baseline = estimateTurnCostLocal({
    model: options.targetModel,
    history: options.history,
    draftText: options.draftText,
    draftAttachments: options.draftAttachments,
    catalog: options.catalog,
    lastAssistantModel: options.lastAssistantModel,
    allModels: options.allModels,
    extraSystemTokens: options.extraSystemTokens,
  })

  const binding: ActiveModelBinding = {
    model: options.helperModel,
    token: options.helperToken,
    thinkingLevel: 'off',
  }

  const attSummary =
    options.draftAttachments && options.draftAttachments.length > 0
      ? `；附件(${options.draftAttachments.length})：${options.draftAttachments.map((a) => `${a.kind}:${a.name}`).join(', ').slice(0, 200)}`
      : ''

  const prompt = [
    `请根据用户的编码指令，仅输出严格 JSON（禁止额外文字）：`,
    `{"estimatedOutputTokens": number, "estimatedTurns": number, "reason": "10字以内中文"}`,
    `约束：estimatedOutputTokens 在 120 到 8000 之间，estimatedTurns 在 1 到 10 之间。`,
    `当前历史消息数：${options.history.length}${attSummary}；用户指令：${options.draftText.slice(0, 600)}`,
  ].join('\n')

  try {
    const out = await streamModel({
      binding,
      messages: [
        { role: 'system', content: '你是极简成本评估器，只返回单行 JSON。', timestamp: Date.now() },
        { role: 'user', content: prompt, timestamp: Date.now() },
      ],
      tools: [],
      maxOutputTokens: 120,
      enablePromptCache: false,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    })

    const raw = out.message.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()

    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) return baseline
    const parsed = JSON.parse(match[0]) as {
      estimatedOutputTokens?: number
      estimatedTurns?: number
      reason?: string
    }
    const outputTokens = Math.max(120, Math.min(8000, Math.round(Number(parsed.estimatedOutputTokens) || baseline.estimatedOutputTokens)))
    const turns = Math.max(1, Math.min(10, Math.round(Number(parsed.estimatedTurns) || baseline.estimatedTurns)))

    const refined = estimateTurnCostLocal({
      model: options.targetModel,
      history: options.history,
      draftText: options.draftText,
      draftAttachments: options.draftAttachments,
      catalog: options.catalog,
      lastAssistantModel: options.lastAssistantModel,
      allModels: options.allModels,
      extraSystemTokens: options.extraSystemTokens,
      overrideOutputTokens: outputTokens,
      overrideTurns: turns,
    })

    const helperRate = resolveModelRate(options.catalog, options.helperModel.id)
    const helperGroupRatio = resolveGroupRatio(options.catalog, options.helperModel.tokenGroup)
    const estimatorCostUsd = calcTurnUsd(
      helperRate,
      helperGroupRatio,
      out.message.usage.inputTokens,
      out.message.usage.cacheReadTokens,
      out.message.usage.outputTokens,
    )

    return {
      ...refined,
      estimator: 'cheap-model-refined',
      estimatorModelId: options.helperModel.id,
      estimatorCostUsd,
      reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 24) : undefined,
    }
  } catch {
    return baseline
  }
}

export function formatUsdEstimate(usd: number): string {
  if (usd <= 0) return '$0.000'
  if (usd < 0.001) return `$${usd.toFixed(5)}`
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(3)}`
}
