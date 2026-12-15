import type { ModelDescriptor } from '@yituo-work/core'
import { matchesConnection } from '../../packages/core/src/connections'
import type { AppSettings, ThreadSummary } from './types'

export function routingPreferences(settings: AppSettings) {
  return {
    preferredBrainModelId: settings.preferredBrainModelId || undefined,
    preferredBrainTokenId: settings.preferredBrainTokenId || undefined,
    preferredHelperModelId: settings.helperModelId || undefined,
    preferredHelperTokenId: settings.helperTokenId || undefined,
  }
}

export function threadSelection(models: ModelDescriptor[], thread: ThreadSummary | undefined, settings: AppSettings) {
  const saved = thread?.selection
  const modelId = saved?.modelId ?? thread?.lastModelId
  const tokenId = saved?.tokenId ?? thread?.lastTokenId
  const routingMode = saved?.routingMode ?? settings.routingMode
  const options = routingPreferences(settings)
  const manual = routingMode === 'manual' && !!modelId
  const eligible = manual ? models : models.filter(m => matchesConnection(m, options))
  const matching = eligible.filter(m => m.id === modelId)
  const selected = matching.find(m => m.tokenId === tokenId) ??
    (tokenId ? undefined : matching.find(m => m.tokenLabel === thread?.lastTokenLabel) ?? (matching.length === 1 ? matching[0] : undefined))
  const preferred = manual ? selected : selected ??
    eligible.find(m => m.id === options.preferredBrainModelId) ?? eligible.find(m => m.vendor === 'codex') ?? eligible[0]
  return {
    selectedModelId: preferred?.id ?? '',
    selectedTokenId: preferred?.tokenId ?? '',
    thinkingLevel: preferred?.supportsReasoning ? saved?.thinkingLevel ?? thread?.lastThinkingLevel ?? 'high' as const : 'off' as const,
    routingMode,
  }
}
