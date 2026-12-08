/**
 * 易拓·Work 独立 Electron utilityProcess 工作进程（基于 E4 实测采纳方案）
 *
 * 职责：
 * - 运行无头代理内核 @yituo-work/core（AgentEngine / 4 个原子工具 / 树状 JSONL 会话 / 双层记忆 / 压缩 / 实时单次成本精估）
 * - 崩溃与重负载完全与 Electron 主进程及 UI 窗口隔离；
 * - 所有状态变化通过不可变事件流推送回主进程。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  AgentEngine,
  compactSessionClientPiDetailed,
  computeModelPoolTopology,
  createEmptyWorkingMemory,
  estimateTurnCostLocal,
  GlobalMemoryStore,
  refineTurnCostWithCheapModel,
  routeTurnSmart,
  SessionStore,
  TokenCircuitBreaker,
  type ActiveModelBinding,
  type AttachmentRef,
  type GlobalMemoryMode,
  type ModelDescriptor,
  type PricingCatalog,
  type RouteDecision,
  type RoutingMode,
  type SkillEntry,
  type SkillInvocationRef,
  type ThinkingLevel,
  type TokenPoolEntry,
  type ToolApprovalDecision,
  type ToolApprovalMode,
  type WorkingMemory,
} from '@yituo-work/core'
import type { CompactThreadResult, FileDiffItem, ThreadSnapshot, ThreadSummary } from '../shared/types'

interface RpcRequest {
  reqId: string
  op:
    | 'configure'
    | 'load-thread'
    | 'send-prompt'
    | 'continue-thread'
    | 'abort-thread'
    | 'switch-model'
    | 'compact-thread'
    | 'abort-compact'
    | 'estimate-cost'
    | 'resolve-approval'
    | 'update-working-memory'
    | 'memory-list'
    | 'memory-add'
    | 'memory-update'
    | 'memory-approve'
    | 'memory-delete'
    | 'debug-seed-long-thread'
    | 'debug-crash'
  payload?: Record<string, unknown>
}

interface WorkerRuntimeConfig {
  userDataDir: string
  approvalMode: ToolApprovalMode
  globalMemoryMode: GlobalMemoryMode
}

let runtimeConfig: WorkerRuntimeConfig | null = null
let globalMemory: GlobalMemoryStore | null = null
const activeEngines = new Map<string, AgentEngine>()
const activeCompactions = new Map<string, AbortController>()
const tokenCircuitBreaker = new TokenCircuitBreaker()
const threadDiffs = new Map<string, Map<string, FileDiffItem>>()
const pendingApprovals = new Map<string, (decision: ToolApprovalDecision) => void>()

function post(msg: Record<string, unknown>): void {
  process.parentPort?.postMessage(msg)
}

function summarizePatchCounts(patch: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

function extractDiffsFromSession(session: SessionStore): Map<string, FileDiffItem> {
  const map = new Map<string, FileDiffItem>()
  for (const entry of session.getPathToLeaf()) {
    if (entry.type !== 'message' || entry.message.role !== 'toolResult') continue
    const d = entry.message.details
    if (!d || typeof d.path !== 'string' || typeof d.patch !== 'string') continue
    const counts = summarizePatchCounts(d.patch)
    map.set(d.path, {
      path: d.path,
      patch: d.patch,
      additions: counts.additions,
      deletions: counts.deletions,
      firstChangedLine: typeof d.firstChangedLine === 'number' ? d.firstChangedLine : 1,
      updatedAt: entry.timestamp,
    })
  }
  return map
}

function buildSnapshot(thread: ThreadSummary, session: SessionStore): ThreadSnapshot {
  const path = session.getPathToLeaf()
  const entries: ThreadSnapshot['entries'] = []
  for (const e of path) {
    if (e.type === 'message') {
      entries.push({ id: e.id, type: 'message', timestamp: e.timestamp, message: e.message })
    } else if (e.type === 'model_change') {
      entries.push({
        id: e.id,
        type: 'model_change',
        timestamp: e.timestamp,
        vendor: e.vendor,
        modelId: e.modelId,
        tokenId: e.tokenId,
        tokenLabel: e.tokenLabel,
      })
    } else if (e.type === 'compaction') {
      entries.push({
        id: e.id,
        type: 'compaction',
        timestamp: e.timestamp,
        firstKeptEntryId: e.firstKeptEntryId,
        tokensBefore: e.tokensBefore,
        tokensAfter: e.tokensAfter,
        summarizedCount: e.summarizedCount,
        summarySource: e.summarySource,
        summaryModel: e.summaryModel,
        readFiles: e.readFiles,
        modifiedFiles: e.modifiedFiles,
        summary: e.summary,
      })
    }
  }

  let diffs = threadDiffs.get(thread.id)
  if (!diffs) {
    diffs = extractDiffsFromSession(session)
    threadDiffs.set(thread.id, diffs)
  }

  const engine = activeEngines.get(thread.id)
  return {
    thread,
    entries,
    workingMemory: session.getLatestWorkingMemory() ?? createEmptyWorkingMemory(),
    diffs: [...diffs.values()],
    isRunning: engine?.isRunning ?? false,
  }
}

function openOrCreateSession(thread: ThreadSummary, cwd: string): SessionStore {
  if (existsSync(thread.sessionPath)) {
    return SessionStore.open(thread.sessionPath)
  }
  return SessionStore.create(thread.sessionPath, cwd, { id: thread.id, title: thread.title })
}

function ensureEngine(
  thread: ThreadSummary,
  cwd: string,
  binding: ActiveModelBinding,
): AgentEngine {
  const existing = activeEngines.get(thread.id)
  if (existing) {
    existing.setApprovalMode(runtimeConfig?.approvalMode ?? 'auto-all')
    return existing
  }
  const session = openOrCreateSession(thread, cwd)
  const artifactDir = join(runtimeConfig?.userDataDir ?? cwd, 'artifacts', thread.id)
  const engine = new AgentEngine({
    session,
    binding,
    cwd,
    artifactDir,
    globalMemory: globalMemory ?? undefined,
    projectionStrategy: 'working-memory',
    approvalMode: runtimeConfig?.approvalMode ?? 'auto-all',
    requestApproval: async (req) => {
      post({ type: 'approval-request', threadId: thread.id, request: req })
      return new Promise<ToolApprovalDecision>((resolve) => {
        pendingApprovals.set(`${thread.id}:${req.toolCallId}`, resolve)
      })
    },
  })

  engine.subscribe((event) => {
    let diff: FileDiffItem | undefined
    if (event.type === 'tool_execution_end' && !event.isError && event.details) {
      const p = event.details.path
      const patch = event.details.patch
      if (typeof p === 'string' && typeof patch === 'string') {
        const counts = summarizePatchCounts(patch)
        diff = {
          path: p,
          patch,
          additions: counts.additions,
          deletions: counts.deletions,
          firstChangedLine: typeof event.details.firstChangedLine === 'number' ? event.details.firstChangedLine : 1,
          updatedAt: new Date().toISOString(),
        }
        let map = threadDiffs.get(thread.id)
        if (!map) {
          map = new Map()
          threadDiffs.set(thread.id, map)
        }
        map.set(p, diff)
      }
    }
    post({ type: 'agent-event', threadId: thread.id, event, diff })
    if (event.type === 'agent_end' && globalMemory) {
      post({ type: 'global-memory-changed', items: globalMemory.list({ includePending: true }) })
    }
  })

  activeEngines.set(thread.id, engine)
  return engine
}

process.parentPort?.on('message', async (rawEvt) => {
  const req = rawEvt.data as RpcRequest
  if (!req || typeof req !== 'object' || !req.reqId) return

  const ok = (data: unknown): void => post({ type: 'rpc-res', reqId: req.reqId, ok: true, data })
  const fail = (err: unknown): void =>
    post({
      type: 'rpc-res',
      reqId: req.reqId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })

  try {
    const p = req.payload ?? {}

    switch (req.op) {
      case 'configure': {
        runtimeConfig = {
          userDataDir: String(p.userDataDir),
          approvalMode: (p.approvalMode as ToolApprovalMode) ?? 'auto-all',
          globalMemoryMode: (p.globalMemoryMode as GlobalMemoryMode) ?? 'auto',
        }
        globalMemory = new GlobalMemoryStore(
          join(runtimeConfig.userDataDir, 'global-memory.json'),
          runtimeConfig.globalMemoryMode,
        )
        globalMemory.setMode(runtimeConfig.globalMemoryMode)
        for (const engine of activeEngines.values()) {
          engine.setApprovalMode(runtimeConfig.approvalMode)
        }
        ok({ globalMemories: globalMemory.list({ includePending: true }) })
        return
      }

      case 'load-thread': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const session = openOrCreateSession(thread, cwd)
        const snapshot = buildSnapshot(thread, session)
        ok(snapshot)
        return
      }

      case 'send-prompt': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const text = String(p.text ?? '')
        const attachments = Array.isArray(p.attachments)
          ? (p.attachments as AttachmentRef[])
          : undefined
        const skillEntries = Array.isArray(p.skillEntries)
          ? (p.skillEntries as SkillEntry[])
          : undefined
        const invokedSkills = Array.isArray(p.invokedSkills)
          ? (p.invokedSkills as SkillInvocationRef[])
          : undefined
        let binding = p.binding as ActiveModelBinding
        let routeDecision: RouteDecision | undefined
        let architectBinding: ActiveModelBinding | undefined
        let escalationBinding: ActiveModelBinding | undefined

        const routingPayload = p.routing as
          | {
              mode: RoutingMode
              models: ModelDescriptor[]
              tokensPool: TokenPoolEntry[]
              catalog: PricingCatalog
              preferredBrainModelId?: string
              preferredBrainTokenId?: string
              preferredHelperModelId?: string
            }
          | undefined

        if (routingPayload && routingPayload.mode !== 'manual' && routingPayload.models.length > 0) {
          const session = activeEngines.get(thread.id)?.session ?? openOrCreateSession(thread, cwd)
          const history = session.buildProjectedMessages().messages
          let lastAssistantModel: { vendor: string; modelId: string; tokenId?: string } | undefined
          for (let i = history.length - 1; i >= 0; i--) {
            const m = history[i]!
            if (m.role === 'assistant') {
              lastAssistantModel = { vendor: m.vendor, modelId: m.model, tokenId: m.tokenId }
              break
            }
          }
          const tokensById = new Map(routingPayload.tokensPool.map((t) => [t.id, t]))
          const unhealthyTokenIds = tokenCircuitBreaker.getUnhealthyTokenIds()
          const preTopo = computeModelPoolTopology(routingPayload.models, routingPayload.catalog, {
            preferredBrainModelId: routingPayload.preferredBrainModelId,
            preferredBrainTokenId: routingPayload.preferredBrainTokenId,
            preferredHelperModelId: routingPayload.preferredHelperModelId,
            unhealthyTokenIds,
          })
          const dispatcherToken = preTopo.dispatcher
            ? tokensById.get(preTopo.dispatcher.tokenId)
            : routingPayload.tokensPool[0]

          routeDecision = await routeTurnSmart({
            mode: routingPayload.mode,
            models: routingPayload.models,
            catalog: routingPayload.catalog,
            history,
            draftText: text,
            attachments,
            invokedSkills,
            currentModel: binding.model,
            currentThinking: binding.thinkingLevel,
            lastAssistantModel,
            preferredBrainModelId: routingPayload.preferredBrainModelId,
            preferredBrainTokenId: routingPayload.preferredBrainTokenId,
            preferredHelperModelId: routingPayload.preferredHelperModelId,
            unhealthyTokenIds,
            dispatcherToken,
          })

          const targetToken = tokensById.get(routeDecision.targetModel.tokenId) ?? binding.token
          binding = {
            model: routeDecision.targetModel,
            token: targetToken,
            thinkingLevel: routeDecision.targetThinking,
          }

          if (routeDecision.architectModel) {
            const brainToken = tokensById.get(routeDecision.architectModel.tokenId)
            if (brainToken) {
              const brainBinding: ActiveModelBinding = {
                model: routeDecision.architectModel,
                token: brainToken,
                thinkingLevel: 'high',
              }
              if (routeDecision.useArchitectHandoff) {
                architectBinding = brainBinding
              }
              escalationBinding = brainBinding
            }
          }
        }

        const engine = ensureEngine(thread, cwd, binding)
        if (
          engine.activeBinding.model.id !== binding.model.id ||
          engine.activeBinding.token.id !== binding.token.id ||
          engine.activeBinding.thinkingLevel !== binding.thinkingLevel
        ) {
          await engine.switchModel(binding)
        }
        // 异步启动，立刻返回确认，过程全部经 agent-event 推流
        void engine
          .prompt(text, attachments, {
            skillEntries,
            invokedSkills,
            routeDecision,
            architectBinding,
            escalationBinding,
          })
          .then((summary) => {
            const lastMetric = summary.metrics[summary.metrics.length - 1]
            if (summary.stopReason === 'error' && lastMetric && lastMetric.httpStatus >= 400) {
              tokenCircuitBreaker.recordFailure(binding.token.id, lastMetric.httpStatus)
            } else if (summary.stopReason !== 'error') {
              tokenCircuitBreaker.recordSuccess(binding.token.id)
            }
          })
          .catch((err) => {
            post({
              type: 'agent-event',
              threadId: thread.id,
              event: { type: 'error', message: err instanceof Error ? err.message : String(err) },
            })
          })
        ok({ started: true })
        return
      }

      case 'continue-thread': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const binding = p.binding as ActiveModelBinding
        const engine = ensureEngine(thread, cwd, binding)
        if (
          engine.activeBinding.model.id !== binding.model.id ||
          engine.activeBinding.token.id !== binding.token.id
        ) {
          await engine.switchModel(binding)
        }
        void engine.continueRun().catch((err) => {
          post({
            type: 'agent-event',
            threadId: thread.id,
            event: { type: 'error', message: err instanceof Error ? err.message : String(err) },
          })
        })
        ok({ started: true })
        return
      }

      case 'abort-thread': {
        const threadId = String(p.threadId)
        activeEngines.get(threadId)?.abort()
        ok({ aborted: true })
        return
      }

      case 'switch-model': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const binding = p.binding as ActiveModelBinding
        const engine = ensureEngine(thread, cwd, binding)
        const res = await engine.switchModel(binding)
        ok(res)
        return
      }

      case 'compact-thread': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const helperBinding = p.helperBinding as ActiveModelBinding | undefined
        const engine = activeEngines.get(thread.id)
        const session = engine?.session ?? openOrCreateSession(thread, cwd)

        if (engine?.isRunning) {
          const blockedResult: CompactThreadResult = {
            status: 'blocked',
            reason: '任务生成中，请稍候完成后再压缩',
            snapshot: buildSnapshot(thread, session),
          }
          ok(blockedResult)
          return
        }

        if (activeCompactions.has(thread.id)) {
          const busyResult: CompactThreadResult = {
            status: 'busy',
            reason: '正在压缩当前会话',
            snapshot: buildSnapshot(thread, session),
          }
          ok(busyResult)
          return
        }

        const controller = new AbortController()
        activeCompactions.set(thread.id, controller)
        try {
          const detailed = await compactSessionClientPiDetailed({
            session,
            keepRecentTokens: 12_000,
            summarizerBinding: helperBinding,
            signal: controller.signal,
            onProgress: (progress) => {
              post({
                type: 'agent-event',
                threadId: thread.id,
                event: { type: 'compaction_progress', ...progress },
              })
            },
          })
          const result: CompactThreadResult = {
            status: detailed.status,
            reason: detailed.reason,
            snapshot: buildSnapshot(thread, session),
            tokensBefore: detailed.tokensBefore,
            tokensAfter: detailed.tokensAfter,
            summarizedCount: detailed.summarizedCount,
            summarySource: detailed.summarySource,
          }
          ok(result)
        } finally {
          if (activeCompactions.get(thread.id) === controller) {
            activeCompactions.delete(thread.id)
          }
        }
        return
      }

      case 'abort-compact': {
        const threadId = String(p.threadId)
        activeCompactions.get(threadId)?.abort()
        ok({ aborted: true })
        return
      }

      case 'estimate-cost': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const draftText = String(p.draftText ?? '')
        const draftAttachments = Array.isArray(p.draftAttachments)
          ? (p.draftAttachments as AttachmentRef[])
          : undefined
        const extraSystemTokens =
          typeof p.extraSystemTokens === 'number' && Number.isFinite(p.extraSystemTokens)
            ? Math.max(0, Math.round(p.extraSystemTokens))
            : 0
        const targetModel = p.targetModel as ModelDescriptor
        const catalog = p.catalog as PricingCatalog
        const allModels = (p.allModels as ModelDescriptor[]) ?? []
        const useCheapModel = Boolean(p.useCheapModel)
        const helperModel = p.helperModel as ModelDescriptor | undefined
        const helperToken = p.helperToken as TokenPoolEntry | undefined

        const session = activeEngines.get(thread.id)?.session ?? openOrCreateSession(thread, cwd)
        const history = session.buildProjectedMessages().messages
        let lastAssistantModel: { vendor: string; modelId: string } | undefined
        for (let i = history.length - 1; i >= 0; i--) {
          const m = history[i]!
          if (m.role === 'assistant') {
            lastAssistantModel = { vendor: m.vendor, modelId: m.model }
            break
          }
        }

        if (useCheapModel && helperModel && helperToken) {
          const refined = await refineTurnCostWithCheapModel({
            targetModel,
            helperModel,
            helperToken,
            history,
            draftText,
            draftAttachments,
            catalog,
            lastAssistantModel,
            allModels,
            extraSystemTokens,
          })
          ok(refined)
          return
        }

        const local = estimateTurnCostLocal({
          model: targetModel,
          history,
          draftText,
          draftAttachments,
          catalog,
          lastAssistantModel,
          allModels,
          extraSystemTokens,
        })
        ok(local)
        return
      }

      case 'resolve-approval': {
        const key = `${String(p.threadId)}:${String(p.toolCallId)}`
        const resolver = pendingApprovals.get(key)
        if (resolver) {
          pendingApprovals.delete(key)
          resolver(p.decision as ToolApprovalDecision)
        }
        ok({ resolved: true })
        return
      }

      case 'update-working-memory': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const memory = p.memory as WorkingMemory
        const session = openOrCreateSession(thread, cwd)
        const next: WorkingMemory = { ...memory, updatedAt: new Date().toISOString() }
        session.appendWorkingMemory(next)
        activeEngines.delete(thread.id)
        ok(next)
        return
      }

      case 'memory-list': {
        ok(globalMemory?.list({ includePending: true }) ?? [])
        return
      }

      case 'memory-add': {
        if (!globalMemory) throw new Error('全局记忆未初始化')
        globalMemory.record({
          scope: p.scope === 'project' ? 'project' : 'global',
          projectPath: typeof p.projectPath === 'string' ? p.projectPath : undefined,
          category: 'preference',
          content: String(p.content ?? ''),
          forceActive: true,
        })
        ok(globalMemory.list({ includePending: true }))
        return
      }

      case 'memory-update': {
        globalMemory?.update(String(p.id), String(p.content ?? ''))
        ok(globalMemory?.list({ includePending: true }) ?? [])
        return
      }

      case 'memory-approve': {
        globalMemory?.approve(String(p.id))
        ok(globalMemory?.list({ includePending: true }) ?? [])
        return
      }

      case 'memory-delete': {
        globalMemory?.remove(String(p.id))
        ok(globalMemory?.list({ includePending: true }) ?? [])
        return
      }

      case 'debug-seed-long-thread': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const rounds = Math.max(10, Number(p.rounds ?? 52))
        const session = SessionStore.create(thread.sessionPath, cwd, { id: thread.id, title: thread.title })
        const vendors: Array<{ vendor: 'codex' | 'claude' | 'deepseek'; model: string; protocol: 'openai-responses' | 'anthropic-messages' | 'deepseek-chat'; tokenLabel: string }> = [
          { vendor: 'codex', model: 'gpt-5.4', protocol: 'openai-responses', tokenLabel: '默认令牌' },
          { vendor: 'claude', model: 'claude-sonnet-4-6', protocol: 'anthropic-messages', tokenLabel: 'Claude 专组' },
          { vendor: 'deepseek', model: 'deepseek-v4.1', protocol: 'deepseek-chat', tokenLabel: 'DeepSeek 专组' },
        ]
        for (let i = 1; i <= rounds; i++) {
          const v = vendors[(i - 1) % vendors.length]!
          if (i > 1 && i % 15 === 1) {
            session.appendModelChange(v.vendor, v.model, 'primary', v.tokenLabel)
          }
          session.appendMessage({
            role: 'user',
            content: `第 ${i} 轮排查：请检查模块 src/mod-${i}.ts 的边界条件并确认单测。`,
            timestamp: Date.now() - (rounds - i) * 5000,
          })
          session.appendMessage({
            role: 'assistant',
            vendor: v.vendor,
            protocol: v.protocol,
            model: v.model,
            tokenId: 'primary',
            tokenLabel: v.tokenLabel,
            thinkingLevel: 'high' as ThinkingLevel,
            content: [
              { type: 'thinking', thinking: `检查第 ${i} 轮变更依赖关系与状态一致性。` },
              { type: 'text', text: `已完成第 ${i} 轮核查，模块 \`src/mod-${i}.ts\` 无回归风险。` },
            ],
            usage: { inputTokens: 420 + i * 20, outputTokens: 90, cacheReadTokens: 280, cacheWriteTokens: 0, totalTokens: 790 + i * 20 },
            stopReason: 'stop',
            timestamp: Date.now() - (rounds - i) * 5000 + 800,
          })
        }
        // 附带一条 300 行真实大 Diff 夹具供右栏展开与滚动性能验证
        const bigPatchLines = ['--- a/src/large-service.ts', '+++ b/src/large-service.ts', '@@ -1,180 +1,220 @@']
        for (let l = 1; l <= 180; l++) {
          if (l % 6 === 0) {
            bigPatchLines.push(`-  const legacyStep_${l} = oldCompute(${l})`)
            bigPatchLines.push(`+  const unifiedStep_${l} = nextCompute(${l}, { cache: true })`)
          } else {
            bigPatchLines.push(`   const stableLine_${l} = ${l}`)
          }
        }
        session.appendMessage({
          role: 'toolResult',
          toolCallId: 'tc_big_diff',
          toolName: 'edit',
          content: [{ type: 'text', text: '已修改 src/large-service.ts（30 处替换）' }],
          isError: false,
          details: {
            path: 'src/large-service.ts',
            patch: bigPatchLines.join('\n'),
            firstChangedLine: 6,
          },
          timestamp: Date.now(),
        })
        session.appendWorkingMemory({
          goal: `完成 ${rounds} 轮跨三厂商重构与大 Diff 审阅`,
          decisions: ['统一客户端压缩与工作记忆锚点', '使用 deepseek-v4.1-flash 承接单次成本精估'],
          modifiedFiles: ['src/large-service.ts'],
          openQuestions: [],
          updatedAt: new Date().toISOString(),
        })
        threadDiffs.delete(thread.id)
        activeEngines.delete(thread.id)
        ok(buildSnapshot(thread, session))
        return
      }

      case 'debug-crash': {
        ok({ crashing: true })
        setTimeout(() => process.exit(137), 15)
        return
      }

      default:
        fail(`未知工作进程指令：${String((req as { op?: unknown }).op)}`)
    }
  } catch (err) {
    fail(err)
  }
})

post({ type: 'ready' })
