/**
 * 易拓·Work 独立 Electron utilityProcess 工作进程（基于 E4 实测采纳方案）
 *
 * 职责：
 * - 运行无头代理内核 @yituo-work/core（AgentEngine / 4 个原子工具 / 树状 JSONL 会话 / 双层记忆 / 压缩 / 实时单次成本精估）
 * - 崩溃与重负载完全与 Electron 主进程及 UI 窗口隔离；
 * - 所有状态变化通过不可变事件流推送回主进程。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  AgentEngine,
  compactSessionClientPiDetailed,
  editTaskMemory,
  estimateTextTokens,
  previousAssistant,
  projectCompletedHistory,
  renderWorkingMemoryBlock,
  createEmptyWorkingMemory,
  estimateTurnCostLocal,
  GlobalMemoryStore,
  refineTurnCostWithCheapModel,
  routeTurnLocal,
  SessionStore,
  TokenCircuitBreaker,
  type ActiveModelBinding,
  type AttachmentRef,
  type GlobalMemoryMode,
  type ModelDescriptor,
  type PricingCatalog,
  type RoutingPool,
  type SkillEntry,
  type SkillInvocationRef,
  type TokenPoolEntry,
  type ToolApprovalDecision,
  type ToolApprovalMode,
  type ToolApprovalRequest,
  type WorkingMemory,
} from '@yituo-work/core'
import { recoverSessionIndex } from './session-index'
import type { CompactThreadResult, FileDiffItem, ThreadSnapshot, ThreadSummary } from '../shared/types'

interface RpcRequest {
  reqId: string
  op:
    | 'configure'
    | 'recover-index'
    | 'load-thread'
    | 'load-workbench'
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
    | 'memory-restore'
    | 'close-thread'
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
const pendingApprovals = new Map<string, {
  request: ToolApprovalRequest
  resolve: (decision: ToolApprovalDecision) => void
}>()

function requireIdle(threadId: string): void {
  if (activeEngines.get(threadId)?.isRunning) throw new Error('请先停止当前任务')
  if (activeCompactions.has(threadId)) throw new Error('会话正在压缩')
}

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
  let start = -1
  let lastMessage: Extract<ThreadSnapshot['entries'][number], { type: 'message' }> | undefined
  for (const [index, e] of path.entries()) {
    if (e.type === 'message') {
      if (e.message.role === 'user' && e.message.intent !== 'steer') {
        if (lastMessage && start >= 0) {
          lastMessage.receipt = session.getTurnReceipt(path.slice(start, index))
        }
        start = index
      }
      lastMessage = { id: e.id, type: 'message', timestamp: e.timestamp, message: e.message }
      entries.push(lastMessage)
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
        summaryTokens: e.summaryTokens,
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
  const approval = pendingApprovals.get(thread.id)
  const last = path.findLast(e => e.type === 'model_change' || (e.type === 'message' && e.message.role === 'assistant'))
  if (last?.type === 'message' && last.message.role === 'assistant') {
    const { model, vendor, tokenId, tokenLabel, thinkingLevel } = last.message
    thread = { ...thread, lastModelId: model, lastVendor: vendor, lastTokenId: tokenId ?? thread.lastTokenId,
      lastTokenLabel: tokenLabel, lastThinkingLevel: thinkingLevel ?? thread.lastThinkingLevel }
  } else if (last?.type === 'model_change') {
    thread = { ...thread, lastModelId: last.modelId, lastVendor: last.vendor,
      lastTokenId: last.tokenId, lastTokenLabel: last.tokenLabel }
  }
  return {
    receipt: start >= 0 ? session.getTurnReceipt(path.slice(start)) : undefined,
    approval: approval && { threadId: thread.id, request: approval.request },
    thread,
    entries,
    workingMemory: session.getLatestWorkingMemory() ?? createEmptyWorkingMemory(),
    diffs: [...diffs.values()],
    isRunning: engine?.isRunning ?? false,
  }
}

function openOrCreateSession(thread: ThreadSummary, cwd: string): SessionStore {
  const active = activeEngines.get(thread.id)
  if (active) return active.session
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
  if (existing) return existing
  const session = openOrCreateSession(thread, cwd)
  const artifactDir = join(runtimeConfig?.userDataDir ?? cwd, 'artifacts', thread.id)
  const engine = new AgentEngine({
    session,
    binding,
    cwd,
    artifactDir,
    globalMemory: globalMemory ?? undefined,
    projectionStrategy: 'working-memory',
    approvalMode: runtimeConfig?.approvalMode ?? 'ask-write-and-bash',
    onModelResult: (tokenId, { message, metrics }) => {
      if (message.stopReason === 'aborted') return
      if (message.stopReason !== 'error') {
        tokenCircuitBreaker.recordSuccess(tokenId)
      } else if ([401, 402, 403, 429].includes(metrics.httpStatus) || metrics.httpStatus >= 500) {
        tokenCircuitBreaker.recordFailure(tokenId, metrics.httpStatus, message.errorMessage)
      }
    },
    requestApproval: (req, signal) => new Promise<ToolApprovalDecision>(resolve => {
      if (signal.aborted) return resolve('deny')
      const request = { ...req, toolCallId: randomUUID() }
      const abort = () => finish('deny')
      const finish = (decision: ToolApprovalDecision) => {
        signal.removeEventListener('abort', abort)
        pendingApprovals.delete(thread.id)
        resolve(decision)
      }
      signal.addEventListener('abort', abort, { once: true })
      pendingApprovals.set(thread.id, { request, resolve: finish })
      post({ type: 'approval-request', threadId: thread.id, request })
    }),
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
        const config: WorkerRuntimeConfig = {
          userDataDir: String(p.userDataDir),
          approvalMode: (p.approvalMode as ToolApprovalMode) ?? 'ask-write-and-bash',
          globalMemoryMode: (p.globalMemoryMode as GlobalMemoryMode) ?? 'confirm',
        }
        globalMemory ??= new GlobalMemoryStore(join(config.userDataDir, 'global-memory.json'), config.globalMemoryMode)
        if (!globalMemory.loadError) globalMemory.setMode(config.globalMemoryMode)
        else if (runtimeConfig && config.globalMemoryMode !== runtimeConfig.globalMemoryMode) throw new Error(globalMemory.loadError)
        runtimeConfig = config
        for (const engine of activeEngines.values()) engine.setApprovalMode(config.approvalMode)
        ok({ globalMemories: globalMemory.list({ includePending: true }), memoryError: globalMemory.loadError })
        return
      }

      case 'recover-index': {
        if (!runtimeConfig) throw new Error('工作区未初始化')
        ok(recoverSessionIndex(runtimeConfig.userDataDir))
        return
      }

      case 'close-thread': {
        const id = String(p.threadId)
        requireIdle(id)
        activeEngines.delete(id)
        threadDiffs.delete(id)
        ok({ closed: true })
        return
      }

      case 'load-workbench':
      case 'load-thread': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        const session = openOrCreateSession(thread, cwd)
        const snapshot = buildSnapshot(thread, session)
        ok(req.op === 'load-workbench' ? {
          activeSnapshot: snapshot,
          runningThreads: [...activeEngines].filter(([, engine]) => engine.isRunning).map(([id]) => id),
          awaitingApproval: [...pendingApprovals.keys()],
        } : snapshot)
        return
      }

      case 'send-prompt':
      case 'continue-thread': {
        const thread = p.thread as ThreadSummary
        const cwd = String(p.cwd)
        requireIdle(thread.id)
        if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error('找不到项目目录，请检查路径')
        const binding = p.binding as ActiveModelBinding
        const initial = (p.previousBinding as ActiveModelBinding | undefined) ?? binding
        const engine = ensureEngine(thread, cwd, initial)
        const pool = p.routing as RoutingPool | undefined
        const routing = pool && { ...pool, unhealthyTokenIds: tokenCircuitBreaker.getUnhealthyTokenIds() }
        const resuming = req.op === 'continue-thread'
        if (resuming && !engine.session.getTurnReceipt()?.canContinue) throw new Error('没有未完成的任务')
        if (!routing || routing.mode === 'manual' || resuming) await engine.switchModel(binding)
        const skillEntries = p.skillEntries as SkillEntry[] | undefined
        const run = resuming
          ? engine.continueRun({ routing, skillEntries })
          : engine.prompt(String(p.text ?? ''), p.attachments as AttachmentRef[] | undefined, {
              routing, skillEntries, invokedSkills: p.invokedSkills as SkillInvocationRef[] | undefined,
            })
        void run.catch(err => post({
          type: 'agent-event', threadId: thread.id,
          event: { type: 'error', message: err instanceof Error ? err.message : String(err) },
        }))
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
        requireIdle(thread.id)
        if (p.modeOnly) {
          ok({ coldCacheEstimatedTokens: 0 })
          return
        }
        const engine = ensureEngine(thread, cwd, (p.previousBinding as ActiveModelBinding | undefined) ?? binding)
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
        let extraSystemTokens =
          typeof p.extraSystemTokens === 'number' && Number.isFinite(p.extraSystemTokens)
            ? Math.max(0, Math.round(p.extraSystemTokens))
            : 0
        const currentModel = p.targetModel as ModelDescriptor
        const catalog = p.catalog as PricingCatalog
        const allModels = (p.allModels as ModelDescriptor[]) ?? []
        const useCheapModel = Boolean(p.useCheapModel)
        const helperModel = p.helperModel as ModelDescriptor | undefined
        const helperToken = p.helperToken as TokenPoolEntry | undefined

        const session = activeEngines.get(thread.id)?.session ?? openOrCreateSession(thread, cwd)
        const original = session.buildProjectedMessages().messages
        const previous = previousAssistant(original)
        const lastAssistantModel = previous && { vendor: previous.vendor, modelId: previous.model, tokenId: previous.tokenId }
        const routing = p.routing as RoutingPool | undefined
        const route = routing && routeTurnLocal({
          ...routing, currentModel, currentThinking: 'medium', history: projectCompletedHistory(original, currentModel),
          draftText, attachments: draftAttachments, invokedSkills: p.invokedSkills as SkillInvocationRef[],
          lastAssistantModel, unhealthyTokenIds: tokenCircuitBreaker.getUnhealthyTokenIds(),
        }).decision
        const targetModel = route?.targetModel ?? currentModel
        const history = projectCompletedHistory(original, targetModel, route?.useArchitectHandoff)
        const memory = session.getLatestWorkingMemory()
        if (memory?.goal) extraSystemTokens += estimateTextTokens(renderWorkingMemoryBlock(memory))
        extraSystemTokens += estimateTextTokens(globalMemory?.renderForSystemPrompt(cwd, draftText) ?? '')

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
        const pending = pendingApprovals.get(String(p.threadId))
        if (!pending || pending.request.toolCallId !== p.toolCallId) throw new Error('确认已失效')
        const decision = p.decision
        pending.resolve(decision === 'allow-once' || decision === 'allow-session' ? decision : 'deny')
        ok({ resolved: true })
        return
      }

      case 'update-working-memory': {
        const thread = p.thread as ThreadSummary
        requireIdle(thread.id)
        const input = p.memory as Pick<WorkingMemory, 'goal' | 'nextStep'>
        const engine = activeEngines.get(thread.id)
        if (engine) ok(engine.updateTask(input))
        else {
          const session = openOrCreateSession(thread, String(p.cwd))
          const next = editTaskMemory(session.getLatestWorkingMemory() ?? createEmptyWorkingMemory(), input)
          session.appendWorkingMemory(next)
          ok(next)
        }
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
          sourceSessionId: typeof p.threadId === 'string' ? p.threadId : undefined,
          forceActive: true,
        })
        ok(globalMemory.list({ includePending: true }))
        return
      }

      case 'memory-update': {
        if (!globalMemory?.update(String(p.id), String(p.content ?? ''))) throw new Error('记忆已失效')
        ok(globalMemory?.list({ includePending: true }) ?? [])
        return
      }

      case 'memory-approve': {
        if (!globalMemory?.approve(String(p.id))) throw new Error('记忆已失效')
        ok(globalMemory?.list({ includePending: true }) ?? [])
        return
      }

      case 'memory-delete': {
        globalMemory?.remove(String(p.id))
        ok(globalMemory?.list({ includePending: true }) ?? [])
        return
      }

      case 'memory-restore': {
        if (!globalMemory?.restore(String(p.id))) throw new Error('已过撤销时间或内容重复')
        ok(globalMemory.list({ includePending: true }))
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
