import { useState } from 'react'
import { useWorkbenchStore } from '../stores/workbench'
import { IconClose } from './Icons'
import { MemoryMode, MemoryPanel } from './MemoryPanel'

export function RightPanel() {
  const rightTab = useWorkbenchStore((s) => s.rightTab)
  const snapshot = useWorkbenchStore((s) => s.snapshot)
  const setRightTab = useWorkbenchStore((s) => s.setRightTab)
  const toggleRightOpen = useWorkbenchStore((s) => s.toggleRightOpen)
  const appendDraftQuote = useWorkbenchStore((s) => s.appendDraftQuote)

  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null)
  const [commentTarget, setCommentTarget] = useState<{ path: string; line: string } | null>(null)
  const [commentText, setCommentText] = useState('')

  const diffs = snapshot?.diffs ?? []
  const activeDiff = diffs.find((d) => d.path === selectedDiffPath) ?? diffs[0]
  const totalAdd = diffs.reduce((s, d) => s + d.additions, 0)
  const totalDel = diffs.reduce((s, d) => s + d.deletions, 0)

  const submitInlineComment = (): void => {
    if (!commentTarget || !commentText.trim()) return
    appendDraftQuote(
      `关于 ${commentTarget.path} 的行内审阅（\`${commentTarget.line.trim().slice(0, 60)}\`）：${commentText.trim()}`,
    )
    setCommentTarget(null)
    setCommentText('')
  }

  return (
    <aside
      data-testid="right-panel"
      className="yw-panel-enter flex h-full shrink-0 flex-col"
      style={{
        width: 'var(--right-w)',
        background: 'var(--bg-app)',
        borderLeft: '1px solid var(--border-hairline)',
      }}
    >
      <div
        className="drag-region flex shrink-0 items-center justify-between gap-2 px-3"
        style={{ height: 'var(--header-h)', borderBottom: '1px solid var(--border-hairline)' }}
      >
        <div className="no-drag yw-segmented inline-flex gap-0.5">
          <button
            type="button"
            data-testid="tab-diff"
            data-active={rightTab === 'diff' ? 'true' : 'false'}
            onClick={() => setRightTab('diff')}
            className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-2.5 py-0.5 text-[12px]"
          >
            变更
          </button>
          <button
            type="button"
            data-testid="tab-memory"
            data-active={rightTab === 'memory' ? 'true' : 'false'}
            onClick={() => setRightTab('memory')}
            className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-2.5 py-0.5 text-[12px]"
          >
            记忆
          </button>
        </div>

        <div className="no-drag flex shrink-0 items-center gap-1.5">
          {rightTab === 'memory' ? (
            <MemoryMode />
          ) : (
            <span className="font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              {diffs.length > 0 ? (
                <>
                  <span style={{ color: 'var(--diff-add-fg)' }}>+{totalAdd}</span>{' '}
                  <span style={{ color: 'var(--diff-del-fg)' }}>-{totalDel}</span>
                </>
              ) : (
                '0 处'
              )}
            </span>
          )}
          <button
            type="button"
            onClick={toggleRightOpen}
            title="收起审阅栏"
            aria-label="收起审阅栏"
            className="yw-transition yw-ghost-muted inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px]"
          >
            <IconClose size={13} />
          </button>
        </div>
      </div>

      {rightTab === 'memory' ? (
        <MemoryPanel />
      ) : (
        <div className="flex-1 overflow-y-auto p-3.5">
          {diffs.length === 0 ? (
            <div className="py-16 text-center text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
              暂无文件变更
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-0.5">
                {diffs.map((d) => {
                  const selected = d.path === activeDiff?.path
                  return (
                    <button
                      key={d.path}
                      type="button"
                      data-active={selected ? 'true' : 'false'}
                      onClick={() => setSelectedDiffPath(d.path)}
                      className="yw-transition yw-sidebar-item flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left"
                      style={{ color: selected ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                    >
                      <span
                        className="truncate font-mono text-[12px]"
                        style={{ fontWeight: selected ? 500 : 400 }}
                      >
                        {d.path}
                      </span>
                      <span className="shrink-0 font-mono text-[11px]">
                        <span style={{ color: 'var(--diff-add-fg)' }}>+{d.additions}</span>{' '}
                        <span style={{ color: 'var(--diff-del-fg)' }}>-{d.deletions}</span>
                      </span>
                    </button>
                  )
                })}
              </div>

              {activeDiff && (
                <div
                  data-testid="diff-viewer"
                  className="overflow-hidden rounded-[11px]"
                  style={{ border: '1px solid var(--border-hairline)', background: 'var(--bg-code)' }}
                >
                  <div
                    className="flex items-center justify-between gap-2 px-3 py-2 font-mono text-[11.5px]"
                    style={{
                      borderBottom: '1px solid var(--border-hairline)',
                      color: 'var(--text-secondary)',
                      background: 'var(--bg-canvas)',
                    }}
                  >
                    <span className="truncate">{activeDiff.path}</span>
                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      L{activeDiff.firstChangedLine}
                    </span>
                  </div>

                  <div className="max-h-[460px] overflow-auto font-mono text-[11.5px] leading-[1.55]">
                    {activeDiff.patch
                      .split(/\r?\n/)
                      .filter((line) => !/^={3,}$/.test(line) && !line.startsWith('Index:'))
                      .map((line, idx) => {
                        const isAdd = line.startsWith('+') && !line.startsWith('+++')
                        const isDel = line.startsWith('-') && !line.startsWith('---')
                        const isHunk = line.startsWith('@@')
                        const interactive = isAdd || isDel
                        return (
                          <div
                            key={idx}
                            onClick={() => {
                              if (interactive) setCommentTarget({ path: activeDiff.path, line })
                            }}
                            className={`whitespace-pre px-3 py-[1px] ${interactive ? 'yw-diff-line-interactive cursor-pointer' : ''}`}
                            style={{
                              background: isAdd
                                ? 'var(--diff-add-bg)'
                                : isDel
                                  ? 'var(--diff-del-bg)'
                                  : 'transparent',
                              color: isAdd
                                ? 'var(--diff-add-fg)'
                                : isDel
                                  ? 'var(--diff-del-fg)'
                                  : isHunk
                                    ? 'var(--text-muted)'
                                    : 'var(--text-secondary)',
                            }}
                          >
                            {line || ' '}
                          </div>
                        )
                      })}
                  </div>
                </div>
              )}

              {commentTarget && (
                <div
                  className="yw-popover-enter rounded-[11px] p-3"
                  style={{
                    background: 'var(--bg-canvas)',
                    border: '1px solid var(--border-strong)',
                  }}
                >
                  <div className="mb-2 truncate font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    批注 · {commentTarget.path}
                  </div>
                  <input
                    type="text"
                    value={commentText}
                    onChange={(e) => setCommentText(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && submitInlineComment()}
                    placeholder="输入修改意见，Enter 回填输入框"
                    autoFocus
                    className="yw-transition yw-input mb-2.5 w-full rounded-[8px] px-2.5 py-1.5 text-[12.5px] outline-none"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setCommentTarget(null)}
                      className="yw-transition yw-ghost-muted cursor-pointer rounded-[7px] px-2.5 py-1 text-[12px]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={submitInlineComment}
                      className="yw-transition yw-btn-primary cursor-pointer rounded-[7px] px-3 py-1 text-[12px] font-medium"
                    >
                      插入输入框
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </aside>
  )
}
