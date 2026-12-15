import { resolve } from 'node:path'
import { estimateTextTokens, type ActiveModelBinding, type ModelDescriptor } from '../../packages/core/src'

export const tokenizer = process.env.YITUO_TOKEN_COUNTER
export const count: (s: string) => number = tokenizer
  ? await import(resolve(tokenizer)).then(m => (s: string) => m.encode(s).length)
  : estimateTextTokens

export function budgetModels(baseUrl: string) {
  function bind(id: string, vendor: ModelDescriptor['vendor'], protocol: ModelDescriptor['protocol']): ActiveModelBinding {
    return {
      model: {
        id, displayName: id, vendor, protocol, supportedEndpoints: [], supportsReasoning: true,
        supportsVision: false, supportsServerCompact: false, contextWindow: 128_000,
        tokenId: id, tokenLabel: id, tokenGroup: 'test',
      },
      token: { id, label: id, source: 'manual', group: 'test', apiKey: 'local-fixture', baseUrl },
      thinkingLevel: 'high',
    }
  }

  const brain = bind('claude-opus-4', 'claude', 'anthropic-messages')
  const worker = bind('deepseek-v4.1', 'deepseek', 'deepseek-chat')
  const fast = bind('deepseek-v4.1-flash', 'deepseek', 'deepseek-chat')
  const bindings = [brain, worker, fast]
  return { brain, worker, fast, bindings }
}
