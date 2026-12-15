import type { ModelDescriptor } from './types'

export interface TopologyOptions {
  preferredBrainModelId?: string
  preferredBrainTokenId?: string
  preferredHelperModelId?: string
  preferredHelperTokenId?: string
  unhealthyTokenIds?: ReadonlySet<string>
}

/** 同一型号同时指定两个角色时，自动执行遵循主模型。精估和摘要独立选择辅助连接。 */
export function preferredConnection(modelId: string, options?: TopologyOptions): string | undefined {
  if (options?.preferredBrainTokenId && modelId === options.preferredBrainModelId) return options.preferredBrainTokenId
  if (options?.preferredHelperTokenId && modelId === options.preferredHelperModelId) return options.preferredHelperTokenId
}

export function matchesConnection(model: ModelDescriptor, options?: TopologyOptions): boolean {
  const preferred = preferredConnection(model.id, options)
  return !preferred || model.tokenId === preferred
}
