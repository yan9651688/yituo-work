import { Fragment } from 'react'
import type { ToolApprovalRequest } from '@yituo-work/core'
import { useWorkbenchStore } from '../stores/workbench'

function Preview({ request }: { request: ToolApprovalRequest }) {
  const { edits, toolName, args } = request
  if (edits) {
    return edits.map(({ oldText, newText }, index) => (
      <Fragment key={index}>
        <div aria-label="修改前" className="flex gap-2 bg-[var(--diff-del-bg)] px-3 py-1 text-[var(--diff-del-fg)]">
          <span aria-hidden="true" className="select-none">−</span>
          <code className="min-w-0">{oldText}</code>
        </div>
        {newText && (
          <div aria-label="修改后" className="flex gap-2 bg-[var(--diff-add-bg)] px-3 py-1 text-[var(--diff-add-fg)]">
            <span aria-hidden="true" className="select-none">+</span>
            <code className="min-w-0">{newText}</code>
          </div>
        )}
      </Fragment>
    ))
  }
  if (toolName === 'read') return null
  const body = toolName === 'bash' ? args.command : toolName === 'write' ? args.content : JSON.stringify(args, null, 2)
  return <code className="block px-3 py-2">{String(body ?? '') || '空文件'}</code>
}

export function ApprovalCard({ request }: { request: ToolApprovalRequest }) {
  const resolve = useWorkbenchStore(s => s.resolveApproval)
  const { toolName, reason, outsideWorkspace, args } = request
  const path = typeof args.path === 'string' ? args.path : ''
  const command = toolName === 'bash'
  const clear = toolName === 'write' && args.content === ''
  const title = toolName === 'edit' ? '修改文件' : clear ? '清空文件' : toolName === 'write' ? '写入文件' : reason
  const button = 'yw-transition cursor-pointer rounded-[8px] px-3 py-1.5 text-[12px]'
  return (
    <section data-testid="approval-card" role="region" aria-label="等待确认"
      className="yw-compact-enter min-w-0 rounded-[14px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3.5 shadow-[var(--shadow-popover)]">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px]">
        <strong className={clear ? 'font-medium text-[var(--status-warn-fg)]' : 'font-medium'}>{title}</strong>
        {outsideWorkspace && toolName !== 'read' && <span className="text-[12px] text-[var(--status-warn-fg)]">工作区外</span>}
        {path && <code className="min-w-0 text-[12px] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{path}</code>}
      </div>
      {toolName !== 'read' && (
        <div data-testid="approval-preview"
          className="mt-2.5 max-h-[26vh] overflow-auto rounded-[7px] bg-[var(--bg-code)] font-mono text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
          <Preview request={request} />
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" className={button + ' yw-btn-primary font-medium'}
          onClick={() => void resolve('allow-once')}>允许本次</button>
        {!outsideWorkspace && !clear && (
          <button type="button" className={button + ' yw-btn-secondary'}
            title={command ? '本会话内允许此模型重复此命令' : '本会话内允许此模型执行同类操作'}
            onClick={() => void resolve('allow-session')}>{command ? '允许同命令' : '本会话允许'}</button>
        )}
        <button type="button" className={button + ' yw-ghost text-[var(--status-err-fg)]'}
          onClick={() => void resolve('deny')}>拒绝</button>
      </div>
    </section>
  )
}
