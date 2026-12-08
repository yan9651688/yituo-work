/**
 * 右栏（采纳方案 2A）：顶部 Apple 风格分段切换「变更 / 记忆」
 * - 「变更」：实时文件 Diff 列表、统一补丁展开与点击行发起行内审阅批注
 * - 「记忆」：上半区「当前任务」工作记忆卡在线编辑，下半区「跨会话」全局记忆增删改与待确认入库
 */

import { useState } from 'react'
import { useWorkbenchStore } from '../stores/workbench'
import { IconClose } from './Icons'

export function RightPanel() {
  const rightTab = useWorkbenchStore((s) => s.rightTab)
  const snapshot = useWorkbenchStore((s) => s.snapshot)
  const globalMemories = useWorkbenchStore((s) => s.globalMemories)
  const setRightTab = useWorkbenchStore((s) => s.setRightTab)
  const toggleRightOpen = useWorkbenchStore((s) => s.toggleRightOpen)
  const appendDraftQuote = useWorkbenchStore((s) => s.appendDraftQuote)
  const updateWorkingMemory = useWorkbenchStore((s) => s.updateWorkingMemory)
  const addGlobalMemory = useWorkbenchStore((s) => s.addGlobalMemory)
  const approveGlobalMemory = useWorkbenchStore((s) => s.approveGlobalMemory)
  const deleteGlobalMemory = useWorkbenchStore((s) => s.deleteGlobalMemory)

  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null)
  const [commentTarget, setCommentTarget] = useState<{ path: string; line: string } | null>(null)
  const [commentText, setCommentText] = useState('')
  const [editingGoal, setEditingGoal] = useState(false)
  const [goalDraft, setGoalDraft] = useState('')
  const [newMemText, setNewMemText] = useState('')
  const [newMemScope, setNewMemScope] = useState<'global' | 'project'>('global')

  const diffs = snapshot?.diffs ?? []
  const activeDiff = diffs.find((d) => d.path === selectedDiffPath) ?? diffs[0]
  const totalAdd = diffs.reduce((s, d) => s + d.additions, 0)
  const totalDel = diffs.reduce((s, d) => s + d.deletions, 0)
  const wm = snapshot?.workingMemory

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
      {/* 顶部 Apple 分段切换与计数 */}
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
          <span className="font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            {rightTab === 'diff' ? (
              diffs.length > 0 ? (
                <>
                  <span style={{ color: 'var(--diff-add-fg)' }}>+{totalAdd}</span>{' '}
                  <span style={{ color: 'var(--diff-del-fg)' }}>-{totalDel}</span>
                </>
              ) : (
                '0 处'
              )
            ) : (
              `${globalMemories.length} 条`
            )}
          </span>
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

      {/* 内容区 */}
      <div className="flex-1 overflow-y-auto p-3.5">
        {rightTab === 'diff' ? (
          diffs.length === 0 ? (
            <div className="py-16 text-center text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
              暂无文件变更
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {/* 变更文件列表（无框柔和选态） */}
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

              {/* 实时统一 Diff 审阅视图 */}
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

              {/* 行内审阅批注盒 */}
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
          )
        ) : (
          <div className="flex flex-col gap-5">
            {/* 层 1：当前任务工作记忆 */}
            <section>
              <div
                className="mb-2 flex items-center justify-between px-0.5 text-[11.5px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>当前任务</span>
                <button
                  type="button"
                  onClick={() => {
                    if (editingGoal && wm) {
                      void updateWorkingMemory({ ...wm, goal: goalDraft })
                      setEditingGoal(false)
                    } else {
                      setGoalDraft(wm?.goal ?? '')
                      setEditingGoal(true)
                    }
                  }}
                  className="yw-transition yw-ghost-muted cursor-pointer rounded-[6px] px-2 py-0.5 text-[11.5px] font-normal"
                >
                  {editingGoal ? '保存' : '编辑'}
                </button>
              </div>

              <div
                data-testid="working-memory-card"
                className="flex flex-col gap-3 rounded-[12px] p-3.5"
                style={{ background: 'var(--bg-canvas)', border: '1px solid var(--border-hairline)' }}
              >
                <div>
                  <div className="mb-1 text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    目标
                  </div>
                  {editingGoal ? (
                    <input
                      type="text"
                      value={goalDraft}
                      onChange={(e) => setGoalDraft(e.target.value)}
                      className="yw-transition yw-input w-full rounded-[7px] px-2.5 py-1.5 text-[12.5px] outline-none"
                    />
                  ) : (
                    <div className="text-[12.5px] leading-[1.55]" style={{ color: 'var(--text-primary)' }}>
                      {wm?.goal || '尚未开始'}
                    </div>
                  )}
                </div>

                {wm && wm.decisions.length > 0 && (
                  <div>
                    <div className="mb-1 text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      已拍板
                    </div>
                    <ul
                      className="m-0 flex list-none flex-col gap-1 p-0 text-[12.5px] leading-[1.5]"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {wm.decisions.map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {wm && wm.modifiedFiles.length > 0 && (
                  <div>
                    <div className="mb-1.5 text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      已改文件
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {wm.modifiedFiles.map((f) => (
                        <span
                          key={f}
                          className="rounded-[6px] px-2 py-0.5 font-mono text-[11px]"
                          style={{
                            background: 'var(--bg-surface)',
                            border: '1px solid var(--border-hairline)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {f}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {wm && wm.openQuestions.length > 0 && (
                  <div>
                    <div className="mb-1 text-[11px] font-medium" style={{ color: 'var(--status-warn-fg)' }}>
                      未解问题
                    </div>
                    <ul
                      className="m-0 flex list-none flex-col gap-1 p-0 text-[12.5px] leading-[1.5]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {wm.openQuestions.map((q, i) => (
                        <li key={i}>{q}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </section>

            {/* 层 2：跨会话全局记忆 */}
            <section>
              <div
                className="mb-2 flex items-center justify-between px-0.5 text-[11.5px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>跨会话</span>
                <span className="font-mono text-[11px] font-normal">{globalMemories.length} 条</span>
              </div>

              <div className="mb-3 flex gap-1.5">
                <select
                  value={newMemScope}
                  onChange={(e) => setNewMemScope(e.target.value as 'global' | 'project')}
                  className="yw-transition yw-input rounded-[8px] px-2 py-1.5 text-[12px] outline-none"
                >
                  <option value="global">全局</option>
                  <option value="project">工作区</option>
                </select>
                <input
                  type="text"
                  data-testid="input-global-memory"
                  value={newMemText}
                  onChange={(e) => setNewMemText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newMemText.trim()) {
                      void addGlobalMemory(newMemScope, newMemText)
                      setNewMemText('')
                    }
                  }}
                  placeholder="新增记忆..."
                  className="yw-transition yw-input min-w-0 flex-1 rounded-[8px] px-2.5 py-1.5 text-[12.5px] outline-none"
                />
                <button
                  type="button"
                  data-testid="btn-add-global-memory"
                  onClick={() => {
                    if (!newMemText.trim()) return
                    void addGlobalMemory(newMemScope, newMemText)
                    setNewMemText('')
                  }}
                  className="yw-transition yw-btn-secondary shrink-0 cursor-pointer whitespace-nowrap rounded-[8px] px-3 py-1.5 text-[12px] font-medium"
                >
                  添加
                </button>
              </div>

              <div className="flex flex-col gap-2">
                {globalMemories.length === 0 ? (
                  <div className="py-6 text-center text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
                    暂无跨会话记忆
                  </div>
                ) : (
                  globalMemories.map((item) => (
                    <div
                      key={item.id}
                      data-testid="global-memory-item"
                      className="flex items-start justify-between gap-2 rounded-[10px] p-3"
                      style={{
                        background: 'var(--bg-canvas)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      <div className="min-w-0 flex-1">
                        <div
                          className="text-[12.5px] leading-[1.5]"
                          style={{ color: 'var(--text-primary)', wordBreak: 'break-word' }}
                        >
                          {item.content}
                        </div>
                        <div className="mt-1.5 flex items-center gap-1.5">
                          <span
                            className="rounded-[5px] px-1.5 py-[1px] text-[10.5px]"
                            style={{ background: 'var(--bg-hover)', color: 'var(--text-secondary)' }}
                          >
                            {item.scope === 'project' ? '工作区' : '全局'}
                          </span>
                          {item.status === 'pending' && (
                            <span
                              className="rounded-[5px] px-1.5 py-[1px] text-[10.5px]"
                              style={{ background: 'var(--status-warn-bg)', color: 'var(--status-warn-fg)' }}
                            >
                              待确认
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        {item.status === 'pending' && (
                          <button
                            type="button"
                            onClick={() => void approveGlobalMemory(item.id)}
                            className="yw-transition yw-ghost cursor-pointer whitespace-nowrap rounded-[6px] px-2 py-0.5 text-[11.5px]"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            记住
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void deleteGlobalMemory(item.id)}
                          className="yw-transition yw-ghost-muted cursor-pointer whitespace-nowrap rounded-[6px] px-2 py-0.5 text-[11.5px]"
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        )}
      </div>
    </aside>
  )
}
