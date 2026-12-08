/**
 * 中栏极简时间线：
 * - 黄金比例空态舞台（BrandMark + 克制字重标题 + 通透浮起建议芯片）
 * - 用户气泡、流式推理折叠块、工具调用折叠/展开卡
 * - 跨模型切换分割线、审批操作条与全屏毛玻璃大图灯箱
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { AssistantMessage, AttachmentRef, SkillInvocationRef, ToolResultMessage, Vendor } from '@yituo-work/core'
import type { ThreadSnapshot } from '../../shared/types'
import { useWorkbenchStore } from '../stores/workbench'
import { BrandMark } from './BrandMark'
import {
  IconArchive,
  IconBolt,
  IconCheck,
  IconChevronRight,
  IconClose,
  IconCompress,
} from './Icons'
import { MarkdownRenderer } from './MarkdownRenderer'

function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function attachmentBadge(att: AttachmentRef): string {
  if (att.kind === 'pdf') return 'PDF'
  const dot = att.name.lastIndexOf('.')
  if (dot > 0 && dot < att.name.length - 1) {
    const ext = att.name.slice(dot + 1).replace(/[^a-z0-9]/gi, '').toUpperCase()
    if (ext) return ext.slice(0, 5)
  }
  return 'TXT'
}

function attachmentMeta(att: AttachmentRef): string {
  if (att.kind === 'pdf' && att.pageCount && att.pageCount > 0) {
    return `${att.pageCount} 页`
  }
  return formatAttachmentSize(att.sizeBytes)
}

function vendorDot(vendor?: Vendor): string {
  if (vendor === 'codex') return 'var(--vendor-codex)'
  if (vendor === 'claude') return 'var(--vendor-claude)'
  if (vendor === 'deepseek') return 'var(--vendor-deepseek)'
  if (vendor === 'other') return 'var(--vendor-other)'
  return 'var(--text-muted)'
}

function CollapsibleThinking({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false)
  if (!text.trim()) return null
  return (
    <div className="mb-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="yw-transition yw-ghost-muted inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px]"
      >
        <IconChevronRight
          size={12}
          className="yw-transition shrink-0"
          style={{ transform: open ? 'rotate(90deg)' : 'rotate(0deg)' }}
        />
        <span>{streaming ? '思考中' : '思考过程'}</span>
      </button>
      {open && (
        <div
          className="mt-1.5 rounded-[10px] px-3.5 py-2.5"
          style={{
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <MarkdownRenderer content={text} streaming={streaming} compact />
        </div>
      )}
    </div>
  )
}

function ToolResultCard({ msg }: { msg: ToolResultMessage }) {
  const [expanded, setExpanded] = useState(false)
  const text = msg.content.map((b) => (b.type === 'text' ? b.text : '[图片]')).join('\n')
  const path = typeof msg.details?.path === 'string' ? msg.details.path : undefined
  const command = typeof msg.details?.command === 'string' ? msg.details.command : undefined
  const summaryTarget = path ?? command ?? msg.toolCallId.slice(0, 12)

  return (
    <div
      data-testid={`tool-card-${msg.toolName}`}
      className="my-0.5 overflow-hidden rounded-[10px] text-[12px]"
      style={{
        background: 'var(--bg-canvas)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="yw-transition yw-sidebar-item flex w-full cursor-pointer items-center justify-between gap-2.5 px-3 py-2 text-left"
        style={{ color: 'var(--text-secondary)' }}
      >
        <div className="flex min-w-0 items-center gap-2 font-mono text-[12px]">
          <span
            className="inline-flex shrink-0 items-center justify-center"
            style={{ color: msg.isError ? 'var(--status-err-fg)' : 'var(--vendor-codex)' }}
          >
            {msg.isError ? <IconClose size={12.5} /> : <IconCheck size={12.5} />}
          </span>
          <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
            {msg.toolName}
          </span>
          <span className="truncate" style={{ color: 'var(--text-muted)' }}>
            {summaryTarget}
          </span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
          <span>{expanded ? '收起' : '展开'}</span>
          <IconChevronRight
            size={12}
            className="yw-transition"
            style={{ transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)' }}
          />
        </span>
      </button>
      {expanded && (
        <pre
          className="max-h-[260px] overflow-auto px-3.5 py-2.5 font-mono text-[11.5px] leading-[1.5]"
          style={{
            margin: 0,
            borderTop: '1px solid var(--border-hairline)',
            color: 'var(--text-secondary)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {text}
        </pre>
      )}
    </div>
  )
}

const AssistantTurnView = memo(function AssistantTurnView({ msg }: { msg: AssistantMessage }) {
  const thinking = msg.content
    .filter((b): b is { type: 'thinking'; thinking: string } => b.type === 'thinking')
    .map((b) => b.thinking)
    .join('\n')
  const texts = msg.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n')

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
        <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: vendorDot(msg.vendor) }} />
        <span className="font-mono">{msg.model}</span>
        {msg.tokenLabel && (
          <span
            className="rounded-[5px] px-1.5 py-[1px] text-[11px]"
            style={{
              background: 'var(--bg-hover)',
              color: 'var(--text-secondary)',
            }}
          >
            {msg.tokenLabel}
          </span>
        )}
        {msg.usage.cacheReadTokens > 0 && (
          <span>缓存命中 {msg.usage.cacheReadTokens.toLocaleString()}</span>
        )}
      </div>

      <CollapsibleThinking text={thinking} />

      {texts && <MarkdownRenderer content={texts} />}

      {msg.stopReason === 'aborted' && (
        <div className="mt-1 text-[12px]" style={{ color: 'var(--status-warn-fg)' }}>
          已中止，可直接切模型或继续执行
        </div>
      )}
      {msg.stopReason === 'error' && (
        <div
          className="mt-1 rounded-[10px] px-3 py-2 text-[12.5px]"
          style={{ background: 'var(--status-err-bg)', color: 'var(--status-err-fg)' }}
        >
          {msg.errorMessage || '请求失败'}
        </div>
      )}
    </div>
  )
})

type SnapshotCompactionEntry = Extract<ThreadSnapshot['entries'][number], { type: 'compaction' }>

function CompactionCheckpointCard({ entry }: { entry: SnapshotCompactionEntry }) {
  const [open, setOpen] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open) {
      panelRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [open])
  const hasAfter = typeof entry.tokensAfter === 'number' && entry.tokensAfter >= 0
  const savedPct =
    hasAfter && entry.tokensBefore > 0 && entry.tokensAfter! < entry.tokensBefore
      ? Math.max(1, Math.round(((entry.tokensBefore - entry.tokensAfter!) / entry.tokensBefore) * 100))
      : null

  const headline = hasAfter
    ? `${entry.summarizedCount ? `已压缩 ${entry.summarizedCount} 条 · ` : '已压缩上下文 · '}${entry.tokensBefore.toLocaleString()} → ${entry.tokensAfter!.toLocaleString()} tokens${savedPct ? ` (-${savedPct}%)` : ''}`
    : `已压缩早期上下文 · ${entry.tokensBefore.toLocaleString()} tokens`

  const hasFiles = (entry.readFiles?.length ?? 0) > 0 || (entry.modifiedFiles?.length ?? 0) > 0

  return (
    <div data-testid="compaction-card" className="yw-compact-enter my-1 flex flex-col items-center">
      <div className="flex w-full items-center gap-3">
        <span className="h-[1px] flex-1" style={{ background: 'var(--border-hairline)' }} />
        <button
          type="button"
          data-testid="btn-toggle-compaction-summary"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="yw-transition yw-ghost inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px]"
          style={{
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-hairline)',
            color: 'var(--text-secondary)',
          }}
        >
          <IconCompress size={12.5} style={{ color: 'var(--status-ok-fg)' }} />
          <span className="font-mono text-[11.5px]">{headline}</span>
          <IconChevronRight
            size={12}
            className="yw-transition shrink-0"
            style={{
              color: 'var(--text-muted)',
              transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
            }}
          />
        </button>
        <span className="h-[1px] flex-1" style={{ background: 'var(--border-hairline)' }} />
      </div>

      {open && (
        <div
          ref={panelRef}
          data-testid="compaction-summary-panel"
          className="yw-popover-enter mt-2.5 w-full rounded-[12px] px-4 py-3 text-left"
          style={{
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
              压缩摘要
            </span>
            <span className="font-mono">
              {entry.summarySource === 'llm' && entry.summaryModel
                ? `AI 摘要 · ${entry.summaryModel}`
                : '本地结构化摘要'}
            </span>
          </div>

          <MarkdownRenderer content={entry.summary || '（无摘要内容）'} compact />

          {hasFiles && (
            <div
              className="mt-2.5 flex flex-wrap gap-1.5 pt-2 text-[11px]"
              style={{ borderTop: '1px solid var(--border-hairline)' }}
            >
              {(entry.modifiedFiles ?? []).map((f) => (
                <span
                  key={`mod:${f}`}
                  className="rounded-[5px] px-1.5 py-0.5 font-mono"
                  style={{ background: 'var(--diff-add-bg)', color: 'var(--diff-add-fg)' }}
                >
                  已改 {f}
                </span>
              ))}
              {(entry.readFiles ?? [])
                .filter((f) => !(entry.modifiedFiles ?? []).includes(f))
                .slice(0, 8)
                .map((f) => (
                  <span
                    key={`read:${f}`}
                    className="rounded-[5px] px-1.5 py-0.5 font-mono"
                    style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
                  >
                    已读 {f}
                  </span>
                ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function InvokedSkillBadges({ items }: { items: readonly SkillInvocationRef[] }) {
  if (items.length === 0) return null
  return (
    <div data-testid="message-invoked-skills" className="flex flex-wrap gap-1.5">
      {items.map((item) => {
        const isSkill = item.source === 'builtin-skill' || item.source === 'workspace' || item.source === 'user'
        return (
          <span
            key={item.id}
            className={`${isSkill ? 'yw-skill-chip' : 'yw-cmd-chip'} inline-flex items-center gap-1 rounded-[6px] px-2 py-[2px] text-[11px] font-medium`}
          >
            {isSkill && <IconBolt size={11} />}
            <span className="font-mono">/{item.command}</span>
            {item.name && item.name.toLowerCase() !== item.command.toLowerCase() && (
              <span className="font-sans font-normal opacity-85">{item.name}</span>
            )}
          </span>
        )
      })}
    </div>
  )
}

export function Timeline() {
  const snapshot = useWorkbenchStore((s) => s.snapshot)
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId)
  const lastRouteEvent = useWorkbenchStore((s) => s.lastRouteEvent)
  const compactionState = useWorkbenchStore((s) => s.compactionState)
  const abortCompact = useWorkbenchStore((s) => s.abortCompact)
  const streamingText = useWorkbenchStore((s) => s.streamingText)
  const streamingThinking = useWorkbenchStore((s) => s.streamingThinking)
  const activeTools = useWorkbenchStore((s) => s.activeTools)
  const pendingApproval = useWorkbenchStore((s) => s.pendingApproval)
  const resolveApproval = useWorkbenchStore((s) => s.resolveApproval)
  const continueThread = useWorkbenchStore((s) => s.continueThread)
  const setDraft = useWorkbenchStore((s) => s.setDraft)

  const bottomRef = useRef<HTMLDivElement>(null)
  const [lightbox, setLightbox] = useState<{ src: string; name: string } | null>(null)
  const [archivedExpanded, setArchivedExpanded] = useState(false)
  const entries = snapshot?.entries ?? []
  const isCompactingHere = Boolean(compactionState.active && compactionState.threadId === activeThreadId)

  // 方案 A：定位最新压缩检查点的切点，将切点前已被压入摘要的早期记录默认折叠归档
  const { archivedEntries, archivedMessageCount, visibleEntries, latestCompactionId } = useMemo(() => {
    let latestIdx = -1
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.type === 'compaction') {
        latestIdx = i
        break
      }
    }
    if (latestIdx === -1) {
      return {
        archivedEntries: [] as ThreadSnapshot['entries'],
        archivedMessageCount: 0,
        visibleEntries: entries,
        latestCompactionId: null as string | null,
      }
    }
    const latest = entries[latestIdx] as SnapshotCompactionEntry
    const keptIdx = latest.firstKeptEntryId
      ? entries.findIndex((e) => e.id === latest.firstKeptEntryId)
      : -1
    if (keptIdx <= 0 || keptIdx > latestIdx) {
      return {
        archivedEntries: [] as ThreadSnapshot['entries'],
        archivedMessageCount: 0,
        visibleEntries: entries,
        latestCompactionId: latest.id,
      }
    }
    const archived = entries.slice(0, keptIdx)
    const msgCount = archived.filter((e) => e.type === 'message' && e.message.role !== 'system').length
    if (msgCount === 0) {
      return {
        archivedEntries: [] as ThreadSnapshot['entries'],
        archivedMessageCount: 0,
        visibleEntries: entries,
        latestCompactionId: latest.id,
      }
    }
    return {
      archivedEntries: archived,
      archivedMessageCount: msgCount,
      visibleEntries: entries.slice(keptIdx),
      latestCompactionId: latest.id,
    }
  }, [entries])

  // 切换会话或产生新压缩检查点时，默认收起归档区，让压缩收拢感立即可见
  useEffect(() => {
    setArchivedExpanded(false)
  }, [activeThreadId, latestCompactionId])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
  }, [entries.length, streamingText, activeTools.length, isCompactingHere])

  useEffect(() => {
    if (!lightbox) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setLightbox(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [lightbox])

  const lastMessage = [...entries].reverse().find((e) => e.type === 'message')
  const canContinue =
    !snapshot?.isRunning &&
    lastMessage?.type === 'message' &&
    lastMessage.message.role === 'assistant' &&
    (lastMessage.message.stopReason === 'aborted' || lastMessage.message.stopReason === 'error')

  if (entries.length === 0 && !snapshot?.isRunning) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 pb-20">
        <div className="flex max-w-[540px] flex-col items-center gap-6 text-center">
          <div className="flex flex-col items-center gap-3.5">
            <div style={{ filter: 'drop-shadow(0 6px 18px rgba(25, 81, 189, 0.14))' }}>
              <BrandMark size={38} />
            </div>
            <h2
              className="m-0 text-[25px] font-medium leading-[1.25] tracking-[-0.025em]"
              style={{ color: 'var(--text-primary)' }}
            >
              开始新任务
            </h2>
          </div>

          <div className="flex flex-wrap justify-center gap-2.5">
            {['排查当前工作区构建报错', '重构模块并补齐单元测试', '审查最近文件变更'].map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setDraft(item)}
                className="yw-transition yw-chip cursor-pointer rounded-[11px] px-3.5 py-2 text-[12.5px] font-normal"
              >
                {item}
              </button>
            ))}
          </div>
        </div>
      </div>
    )
  }

  const renderEntry = (entry: ThreadSnapshot['entries'][number]) => {
    if (entry.type === 'model_change') {
      return (
        <div
          key={entry.id}
          data-testid="handoff-divider"
          className="my-1 flex items-center gap-3 text-[11.5px]"
          style={{ color: 'var(--text-muted)' }}
        >
          <span className="h-[1px] flex-1" style={{ background: 'var(--border-hairline)' }} />
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5"
            style={{
              background: 'var(--bg-canvas)',
              border: '1px solid var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <span className="h-[6px] w-[6px] rounded-full" style={{ background: vendorDot(entry.vendor) }} />
            <span className="font-mono">{entry.modelId}</span>
            <span style={{ color: 'var(--text-muted)' }}>· {entry.tokenLabel}</span>
          </span>
          <span className="h-[1px] flex-1" style={{ background: 'var(--border-hairline)' }} />
        </div>
      )
    }

    if (entry.type === 'compaction') {
      return <CompactionCheckpointCard key={entry.id} entry={entry} />
    }

    const msg = entry.message
    if (msg.role === 'system') return null

    if (msg.role === 'user') {
      const attachments = msg.attachments ?? []
      const invokedSkills = msg.invokedSkills ?? []
      const rawText =
        typeof msg.content === 'string'
          ? msg.content
          : msg.content
              .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
              .map((b) => b.text)
              .join('\n')
      const text =
        !rawText && attachments.length === 0 && Array.isArray(msg.content)
          ? msg.content.map((b) => (b.type === 'text' ? b.text : '[图片]')).join('\n')
          : rawText
      const hasText = text.trim().length > 0
      const imageAtts = attachments.filter((a) => a.kind === 'image' && Boolean(a.previewUrl))
      const fileAtts = attachments.filter((a) => a.kind !== 'image' || !a.previewUrl)

      return (
        <div key={entry.id} className="flex justify-end">
          <div
            className="flex max-w-[82%] flex-col gap-2 rounded-[14px] px-4 py-2.5 text-[14px] font-normal leading-[1.65]"
            style={{
              background: 'var(--bg-user-bubble)',
              color: 'var(--text-primary)',
              wordBreak: 'break-word',
            }}
          >
            {invokedSkills.length > 0 && <InvokedSkillBadges items={invokedSkills} />}

            {imageAtts.length > 0 && (
              <div data-testid="message-attachments-images" className="flex flex-wrap gap-2">
                {imageAtts.map((att) => (
                  <button
                    key={att.id}
                    type="button"
                    data-testid={`message-image-${att.id}`}
                    onClick={() => setLightbox({ src: att.previewUrl!, name: att.name })}
                    title={att.name}
                    className="yw-transition block cursor-zoom-in overflow-hidden rounded-[9px] p-0 hover:opacity-90"
                    style={{
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <img
                      src={att.previewUrl}
                      alt={att.name}
                      draggable={false}
                      className="block max-h-[140px] max-w-[200px] object-cover"
                    />
                  </button>
                ))}
              </div>
            )}

            {fileAtts.length > 0 && (
              <div data-testid="message-attachments-files" className="flex flex-wrap gap-1.5">
                {fileAtts.map((att) => (
                  <span
                    key={att.id}
                    data-testid={`message-file-${att.id}`}
                    title={att.name}
                    className="inline-flex max-w-[240px] items-center gap-1.5 rounded-[8px] px-2 py-1 text-[11.5px]"
                    style={{
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <span
                      className="shrink-0 rounded-[4px] px-1 py-[1px] font-mono text-[10px] font-medium"
                      style={{
                        background: 'var(--bg-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {att.kind === 'image' ? 'IMG' : attachmentBadge(att)}
                    </span>
                    <span className="truncate font-medium">{att.name}</span>
                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {attachmentMeta(att)}
                    </span>
                  </span>
                ))}
              </div>
            )}

            {hasText && <div className="whitespace-pre-wrap">{text}</div>}
          </div>
        </div>
      )
    }

    if (msg.role === 'assistant') {
      return <AssistantTurnView key={entry.id} msg={msg} />
    }

    if (msg.role === 'toolResult') {
      return <ToolResultCard key={entry.id} msg={msg} />
    }

    return null
  }

  return (
    <div data-testid="timeline-scroll" className="flex-1 overflow-y-auto px-6 pt-5 pb-6">
      <div className="mx-auto flex max-w-[740px] flex-col gap-5">
        {/* 方案 A：切点前已压缩归档的早期历史消息默认折叠，一键展开回看原文 */}
        {archivedMessageCount > 0 && (
          <div data-testid="compaction-archived-group" className="yw-compact-enter flex flex-col gap-3">
            <button
              type="button"
              data-testid="compaction-archived-toggle"
              aria-expanded={archivedExpanded}
              onClick={() => setArchivedExpanded((v) => !v)}
              className="yw-transition yw-ghost flex w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] px-3.5 py-2 text-left text-[12px]"
              style={{
                background: 'var(--bg-canvas)',
                border: '1px dashed var(--border-strong)',
                color: 'var(--text-secondary)',
              }}
            >
              <span className="inline-flex items-center gap-2">
                <IconArchive size={13} style={{ color: 'var(--text-muted)' }} />
                <span>已归档早期 {archivedMessageCount} 条消息</span>
              </span>
              <span className="inline-flex items-center gap-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                <span>{archivedExpanded ? '收起原文' : '展开原文'}</span>
                <IconChevronRight
                  size={12}
                  className="yw-transition"
                  style={{ transform: archivedExpanded ? 'rotate(90deg)' : 'rotate(0deg)' }}
                />
              </span>
            </button>

            {archivedExpanded && (
              <div
                data-testid="compaction-archived-entries"
                className="yw-popover-enter flex flex-col gap-4 pl-3.5"
                style={{
                  borderLeft: '2px solid var(--border-hairline)',
                  opacity: 0.82,
                }}
              >
                {archivedEntries.map((entry) => renderEntry(entry))}
              </div>
            )}
          </div>
        )}

        {visibleEntries.map((entry) => renderEntry(entry))}

        {/* 压缩进行中活态过程卡 */}
        {isCompactingHere && (
          <div
            data-testid="compaction-progress-card"
            className="yw-compact-enter rounded-[12px] px-4 py-3"
            style={{
              background: 'var(--bg-canvas)',
              border: '1px solid var(--border-strong)',
            }}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5 text-[12.5px]">
                <IconCompress size={14} className="yw-compress-active shrink-0" style={{ color: 'var(--text-primary)' }} />
                <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                  {compactionState.message || '正在压缩早期上下文'}
                </span>
                {typeof compactionState.tokensBefore === 'number' && compactionState.tokensBefore > 0 && (
                  <span className="shrink-0 font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    {compactionState.tokensBefore.toLocaleString()} tokens
                  </span>
                )}
              </div>
              <button
                type="button"
                data-testid="btn-abort-compact"
                onClick={() => void abortCompact()}
                className="yw-transition yw-ghost-muted shrink-0 cursor-pointer rounded-[6px] px-2 py-0.5 text-[11.5px]"
              >
                取消
              </button>
            </div>
            {compactionState.previewText && (
              <div
                className="mt-2 truncate font-mono text-[11.5px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {compactionState.previewText.replace(/\s+/g, ' ')}
              </div>
            )}
          </div>
        )}

        {/* v1.1 多令牌智能大脑路由决策指示条 */}
        {lastRouteEvent && (
          <div
            data-testid="route-decision-banner"
            className="yw-compact-enter flex items-center justify-center"
          >
            <div
              className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px]"
              style={{
                background: 'var(--skill-accent-bg)',
                border: '1px solid var(--skill-accent-border)',
                color: 'var(--skill-accent-fg)',
              }}
            >
              <IconBolt size={12} className="shrink-0" />
              {lastRouteEvent.phase === 'architect_planning' && lastRouteEvent.architectModelId ? (
                <span>
                  大脑 <strong className="font-mono font-medium">{lastRouteEvent.architectModelId}</strong> 正在定盘…
                </span>
              ) : lastRouteEvent.phase === 'architect_ready' && lastRouteEvent.architectModelId ? (
                <span>
                  大脑 <strong className="font-mono font-medium">{lastRouteEvent.architectModelId}</strong> 定盘 →{' '}
                  <strong className="font-mono font-medium">{lastRouteEvent.modelId}</strong> 执行
                </span>
              ) : lastRouteEvent.phase === 'escalated' ? (
                <span>
                  {lastRouteEvent.reason} → <strong className="font-mono font-medium">{lastRouteEvent.modelId}</strong>
                </span>
              ) : (
                <span>
                  {lastRouteEvent.reason} → <strong className="font-mono font-medium">{lastRouteEvent.modelId}</strong>
                </span>
              )}
              {typeof lastRouteEvent.estimatedSavingsPct === 'number' && lastRouteEvent.estimatedSavingsPct > 0 && (
                <span
                  className="rounded-full px-1.5 py-[0.5px] font-mono text-[10.5px] font-medium"
                  style={{ background: 'var(--bg-surface)', color: 'var(--status-ok-fg)' }}
                >
                  省 {lastRouteEvent.estimatedSavingsPct}%
                </span>
              )}
            </div>
          </div>
        )}

        {/* 正在流式输出 */}
        {snapshot?.isRunning && (
          <div data-testid="streaming-turn" className="flex flex-col gap-2">
            <CollapsibleThinking text={streamingThinking} streaming />
            {streamingText ? (
              <MarkdownRenderer content={streamingText} streaming />
            ) : (
              <div className="flex items-center gap-2 py-1 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
                <span
                  className="yw-streaming-dot h-[6px] w-[6px] rounded-full"
                  style={{ background: 'var(--text-secondary)' }}
                />
                <span>生成中</span>
              </div>
            )}

            {activeTools.map((t) => (
              <div
                key={t.toolCallId}
                className="rounded-[10px] px-3 py-2 font-mono text-[12px]"
                style={{
                  background: 'var(--bg-canvas)',
                  border: '1px solid var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2">
                    {t.done ? (
                      <span
                        className="inline-flex items-center"
                        style={{ color: t.isError ? 'var(--status-err-fg)' : 'var(--vendor-codex)' }}
                      >
                        {t.isError ? <IconClose size={12.5} /> : <IconCheck size={12.5} />}
                      </span>
                    ) : (
                      <span
                        className="yw-streaming-dot h-[6px] w-[6px] rounded-full"
                        style={{ background: 'var(--text-secondary)' }}
                      />
                    )}
                    <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                      {t.toolName}
                    </span>
                  </span>
                  {t.durationMs !== undefined && (
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {t.durationMs}ms
                    </span>
                  )}
                </div>
                {t.chunks && (
                  <pre
                    className="mt-1.5 max-h-[120px] overflow-auto text-[11.5px] leading-[1.45]"
                    style={{ margin: 0, color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}
                  >
                    {t.chunks}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}

        {/* 审批卡片（仅当用户在设置切回非全自动模式时出现） */}
        {pendingApproval && (
          <div
            data-testid="approval-card"
            className="rounded-[14px] p-4"
            style={{
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-popover)',
            }}
          >
            <div className="mb-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
              需要确认 · {pendingApproval.request.toolName}
            </div>
            <div className="mb-3.5 font-mono text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              {JSON.stringify(pendingApproval.request.args)}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void resolveApproval('allow-once')}
                className="yw-transition yw-btn-primary cursor-pointer rounded-[8px] px-3 py-1.5 text-[12px] font-medium"
              >
                允许本次
              </button>
              <button
                type="button"
                onClick={() => void resolveApproval('allow-session')}
                className="yw-transition yw-btn-secondary cursor-pointer rounded-[8px] px-3 py-1.5 text-[12px]"
              >
                本会话允许
              </button>
              <button
                type="button"
                onClick={() => void resolveApproval('deny')}
                className="yw-transition yw-ghost cursor-pointer rounded-[8px] px-3 py-1.5 text-[12px]"
                style={{ color: 'var(--status-err-fg)' }}
              >
                拒绝
              </button>
            </div>
          </div>
        )}

        {canContinue && (
          <div>
            <button
              type="button"
              data-testid="btn-continue-thread"
              onClick={() => void continueThread()}
              className="yw-transition yw-btn-secondary cursor-pointer rounded-[9px] px-3.5 py-1.5 text-[12.5px]"
            >
              继续执行
            </button>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* 极简全屏毛玻璃大图预览灯箱 */}
      {lightbox && (
        <div
          data-testid="attachment-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.name}
          onClick={() => setLightbox(null)}
          className="yw-lightbox-enter fixed inset-0 z-50 flex flex-col items-center justify-center p-6"
          style={{
            background: 'rgba(10, 12, 16, 0.78)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
          }}
        >
          <button
            type="button"
            data-testid="btn-close-lightbox"
            aria-label="关闭预览"
            onClick={() => setLightbox(null)}
            className="yw-transition fixed top-5 right-5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full hover:opacity-100"
            style={{
              background: 'rgba(255, 255, 255, 0.14)',
              border: '1px solid rgba(255, 255, 255, 0.2)',
              color: '#ffffff',
            }}
          >
            <IconClose size={15} />
          </button>
          <img
            src={lightbox.src}
            alt={lightbox.name}
            draggable={false}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[84vh] max-w-[88vw] rounded-[12px] object-contain"
            style={{ boxShadow: '0 24px 64px rgba(0, 0, 0, 0.55)' }}
          />
          <div
            onClick={(e) => e.stopPropagation()}
            className="mt-3 max-w-[70vw] truncate rounded-full px-3 py-1 text-[12px]"
            style={{
              background: 'rgba(255, 255, 255, 0.12)',
              color: 'rgba(255, 255, 255, 0.9)',
            }}
          >
            {lightbox.name}
          </div>
        </div>
      )}
    </div>
  )
}
