import { useState } from 'react'
import type { RouteEventPayload, TurnReceipt } from '@yituo-work/core'
import { IconChevronRight } from './Icons'

const callNames: Record<string, string> = {
  dispatcher: '分流', architect_plan: '规划', assistant: '回复', worker: '执行',
  retry: '重试', overflow: '重试', handoff_brief: '交接', compaction: '摘要',
}

interface Props {
  route: RouteEventPayload | null
  receipt?: TurnReceipt
  running: boolean
  historical?: boolean
}

function Breakdown({ receipt }: { receipt: TurnReceipt }) {
  const { calls, route } = receipt
  let input = 0
  let output = 0
  let cached = 0
  let written = 0
  for (const { usage } of calls) {
    input += usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
    output += usage.outputTokens
    cached += usage.cacheReadTokens
    written += usage.cacheWriteTokens
  }
  return (
    <div className="yw-compact-enter mt-2 grid min-w-0 gap-1.5 border-l border-[var(--border-strong)] pl-3 text-[var(--text-secondary)]">
      {route && route.phase !== 'architect_planning' && <span>{route.reason}</span>}
      {route?.planPreview && <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{route.planPreview}</p>}
      {input + output > 0 && (
        <div className="flex flex-wrap gap-x-3 tabular-nums">
          <span>输入 {input.toLocaleString()}</span>
          <span>输出 {output.toLocaleString()}</span>
          {cached > 0 && <span>缓存命中 {cached.toLocaleString()}</span>}
          {written > 0 && <span>写入缓存 {written.toLocaleString()}</span>}
        </div>
      )}
      {calls.map(({ modelId, tokenLabel, kind, tools, usage }, i) => (
        <div key={i} className="flex min-w-0 items-center gap-2">
          <span className="max-w-[32%] truncate">{tools?.join(' · ') || callNames[kind] || '请求'}</span>
          <span className="min-w-0 truncate font-mono" title={modelId + ' · ' + tokenLabel}>{modelId}</span>
          <span className="truncate text-[var(--text-muted)]" title={tokenLabel}>{tokenLabel}</span>
          <span className="ml-auto shrink-0 tabular-nums">
            {usage.totalTokens ? usage.totalTokens.toLocaleString() + ' Token' : '未报告'}
          </span>
        </div>
      ))}
    </div>
  )
}

export function TurnUsage({ route, receipt, running, historical }: Props) {
  const [expanded, setExpanded] = useState(false)
  if (running) {
    if (!route) return null
    return (
      <div data-testid="route-decision-banner" role="status" className="flex min-w-0 gap-2 text-[12px] text-[var(--text-secondary)]">
        <span className="shrink-0">{route.phase === 'architect_planning' ? '正在规划' : route.reason}</span>
        <span className="truncate font-mono">{route.modelId}</span>
      </div>
    )
  }
  if (!receipt) return null
  const { calls, stopReason } = receipt
  const testId = historical ? 'historical-usage' : 'turn-usage'
  const stopped = stopReason === 'aborted' ? '已停止' : stopReason === 'length' ? '达到上限' :
    stopReason === 'error' ? '未完成' : receipt.pendingVerification === 'test' ? '测试待核实' :
    receipt.pendingVerification === 'change' ? '改动待核实' : receipt.canContinue ? '已中断' : ''
  if (!calls.length) return stopped
    ? <span data-testid={testId} className="text-[11.5px] text-[var(--status-warn-fg)]">{stopped}</span>
    : null
  const total = calls.reduce((sum, call) => sum + call.usage.totalTokens, 0)
  const incomplete = calls.some(call => !call.usage.totalTokens)
  const models = calls.map(c => c.modelId).filter((id, i, ids) => i === 0 || id !== ids[i - 1]).join(' → ')
  return (
    <details
      data-testid={testId}
      className="group/usage min-w-0 text-[11.5px] text-[var(--text-muted)]"
      onToggle={e => {
        const el = e.currentTarget
        setExpanded(el.open)
        if (el.open) requestAnimationFrame(() => {
          const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
          if (el.open) el.scrollIntoView({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' })
        })
      }}
    >
      <summary
        className="flex cursor-pointer list-none items-center gap-2 hover:text-[var(--text-primary)]"
        data-testid={receipt.route && !historical ? 'route-decision-banner' : undefined}
      >
        {stopped && <span className="shrink-0 text-[var(--status-warn-fg)]">{stopped}</span>}
        <span className="truncate font-mono" title={models}>{models}</span>
        <span className="shrink-0 tabular-nums">
          {total ? (incomplete ? '已报告 ' : '') + total.toLocaleString() + ' Token' : '用量未报告'}
        </span>
        <IconChevronRight size={12} className="yw-transition shrink-0 group-open/usage:rotate-90" />
      </summary>
      {expanded && <Breakdown receipt={receipt} />}
    </details>
  )
}
