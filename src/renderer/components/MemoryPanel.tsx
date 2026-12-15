import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { create } from 'zustand'
import type { GlobalMemoryItem, WorkingMemory } from '@yituo-work/core'
import { buildTaskHandoff, memoryKey } from '../../../packages/core/src/memory-text'
import type { ThreadSummary } from '../../shared/types'
import { useWorkbenchStore } from '../stores/workbench'
import { IconSearch } from './Icons'

const maxLength = 500
const button = 'yw-transition yw-ghost shrink-0 cursor-pointer rounded-[6px] px-2 py-1 text-[12px] disabled:cursor-default disabled:opacity-45'
const heading = 'text-[12px] font-medium text-[var(--text-secondary)]'
const body = 'whitespace-pre-wrap text-[13px] leading-[1.6] [overflow-wrap:anywhere]'
const errorText = 'text-[12px] text-[var(--status-err-fg)]'

function useAction() {
  const [action, setAction] = useState<{ state: 'pending'; name: string } | { state: 'failed'; error: string } | null>(null)
  const inFlight = useRef(false)
  const pending = action?.state === 'pending'
  const run = async (name: string, submit: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true
    setAction({ name, state: 'pending' })
    try {
      await submit()
      setAction(null)
    } catch (cause) {
      const hint = cause instanceof Error
        ? cause.message.match(/请移除密码或密钥|请移除代码块|这条记忆已存在|请选择项目|记忆不能超过 500 字|目标需在 500 字以内|下一步需在 500 字以内/)?.[0]
        : undefined
      setAction({ state: 'failed', error: hint ?? name + '失败，请重试' })
    } finally {
      inFlight.current = false
    }
  }
  return {
    run,
    pending,
    reset: () => setAction(null),
    label: (name: string) => pending && action.name === name ? name + '中' : name,
    error: action?.state === 'failed' ? action.error : '',
  }
}

export function MemoryMode() {
  const mode = useWorkbenchStore((s) => s.settings.globalMemoryMode)
  const updateSettings = useWorkbenchStore((s) => s.updateSettings)
  const memoryError = useWorkbenchStore((s) => s.memoryError)
  const action = useAction()
  return (
    <div className="flex flex-col items-end">
      <select
        aria-label="记忆模式"
        data-testid="memory-mode"
        className={button}
        disabled={action.pending || !!memoryError}
        value={mode}
        onChange={(e) => {
          const value = e.target.value
          if (value === 'auto' || value === 'confirm' || value === 'off') {
            void action.run('设置', () => updateSettings({ globalMemoryMode: value }))
          }
        }}
      >
        <option value="auto">自动记住</option>
        <option value="confirm">先确认</option>
        <option value="off">暂停使用</option>
      </select>
      {action.error && <span role="alert" className={errorText}>{action.error}</span>}
    </div>
  )
}

type EditorProps =
  | { kind: 'add'; items: GlobalMemoryItem[]; hasProject: boolean; onAdded: () => void }
  | { kind: 'edit'; items: GlobalMemoryItem[]; item: GlobalMemoryItem; onClose: () => void }
  | { kind: 'goal'; memory: WorkingMemory; locked: boolean; onClose: () => void }

function MemoryEditor(props: EditorProps) {
  const addGlobalMemory = useWorkbenchStore((s) => s.addGlobalMemory)
  const updateGlobalMemory = useWorkbenchStore((s) => s.updateGlobalMemory)
  const updateWorkingMemory = useWorkbenchStore((s) => s.updateWorkingMemory)
  const memoryError = useWorkbenchStore((s) => s.memoryError)
  const action = useAction()
  const adding = props.kind === 'add'
  const original = adding ? '' : props.kind === 'edit' ? props.item.content : props.memory.goal
  const [text, setText] = useState(original)
  const previousStep = props.kind === 'goal' ? props.memory.nextStep ?? '' : ''
  const [nextStep, setNextStep] = useState(previousStep)
  const [scope, setScope] = useState<GlobalMemoryItem['scope']>('project')
  const content = text.trim()
  const target = props.kind === 'edit' ? props.item.scope : scope
  const duplicate = props.kind !== 'goal' && !!content && props.items.some((entry) =>
    entry.scope === target && memoryKey(entry.content) === memoryKey(content) && (adding || entry.id !== props.item.id)
  )
  const needsProject = adding && scope === 'project' && !props.hasProject
  const disabled = action.pending || (props.kind === 'goal' ? props.locked : !!memoryError)
  const changed = content !== original || nextStep.trim() !== previousStep
  const needsGoal = props.kind === 'goal' && !content && !!nextStep.trim()
  const canSave = !disabled && !needsProject && !duplicate && !!content && changed &&
    text.length <= maxLength && nextStep.length <= maxLength
  const verb = adding ? '添加' : '保存'
  const cancel = () => {
    if (action.pending) return
    if (!adding) return props.onClose()
    setText('')
    setScope('project')
    action.reset()
  }
  const save = () => {
    if (!canSave) return
    void action.run(verb, async () => {
      if (adding) {
        await addGlobalMemory(scope, content)
        setText('')
        setScope('project')
        props.onAdded()
        return
      }
      if (props.kind === 'edit') await updateGlobalMemory(props.item.id, content)
      else await updateWorkingMemory({ goal: content, nextStep: nextStep.trim() })
      props.onClose()
    })
  }

  const editKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') cancel()
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (!e.repeat) save()
    }
  }

  return (
    <div className={adding ? '' : 'yw-popover-enter'}>
      <div className="yw-transition flex items-start gap-1 rounded-[10px] border border-[var(--border-strong)] p-1.5 focus-within:border-[var(--border-focus)]">
        {adding && (
          <select
            data-testid="memory-scope"
            aria-label="记忆范围"
            value={scope}
            onChange={(e) => {
              setScope(e.target.value === 'global' ? 'global' : 'project')
              action.reset()
            }}
            className={button}
            disabled={disabled}
          >
            <option value="project" disabled={!props.hasProject}>{props.hasProject ? '本项目' : '选范围'}</option>
            <option value="global">全局</option>
          </select>
        )}
        <textarea
          data-testid={adding ? 'input-global-memory' : 'memory-editor'}
          aria-label={adding ? '添加记忆' : props.kind === 'edit' ? '编辑记忆' : '任务目标'}
          placeholder={needsProject ? '请选择范围' : adding ? '添加一条记忆' : props.kind === 'goal' ? '填写任务目标' : undefined}
          required={props.kind === 'goal'}
          className="field-sizing-content max-h-40 min-w-0 flex-1 resize-none px-1.5 py-1 text-[13px] leading-[1.55] outline-none disabled:opacity-60"
          rows={adding ? 1 : 2}
          autoFocus={!adding}
          disabled={disabled || needsProject}
          maxLength={maxLength}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            action.reset()
          }}
          onKeyDown={editKey}
        />
        {adding && (
          <button type="button" data-testid="btn-add-global-memory" className={button} disabled={!canSave} onClick={save}>
            {action.label(verb)}
          </button>
        )}
      </div>
      {props.kind === 'goal' && (
        <label className="mt-2 block">
          <span className={heading}>下一步{nextStep.length >= 450 ? ' ' + nextStep.length + '/' + maxLength : ''}</span>
          <textarea
            data-testid="working-next-input"
            className="yw-transition field-sizing-content mt-1 block max-h-32 w-full resize-none rounded-[10px] border border-[var(--border-strong)] p-2 text-[13px] leading-[1.55] outline-none focus:border-[var(--border-focus)]"
            rows={1}
            maxLength={maxLength}
            value={nextStep}
            disabled={disabled}
            placeholder="可选"
            onChange={e => { setNextStep(e.target.value); action.reset() }}
            onKeyDown={editKey}
          />
        </label>
      )}
      <div className="flex flex-wrap items-center justify-end gap-1 empty:hidden [&:not(:empty)]:mt-1">
        {needsGoal && <span role="status" className={heading + ' mr-auto'}>请填写目标</span>}
        {(duplicate || action.error) && (
          <span role="alert" className={`mr-auto ${errorText}`}>{duplicate ? '已有相同记忆' : action.error}</span>
        )}
        {text.length >= 450 && <span className="text-[11px] text-[var(--text-secondary)]">{text.length}/{maxLength}</span>}
        {!adding && (
          <>
            <button type="button" data-testid="memory-cancel" className={button} onClick={cancel} disabled={action.pending}>
              取消
            </button>
            <button type="button" data-testid="memory-save" className={button} disabled={!canSave} onClick={save}>
              {action.label(verb)}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function MemoryText({ text }: { text: string }) {
  const paragraph = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const node = paragraph.current
    if (!node || expanded) return
    const measure = () => setClipped(node.scrollHeight > node.clientHeight)
    measure()
    if (text.length < 60 && !text.includes('\n')) return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, expanded])

  return (
    <>
      <p ref={paragraph} className={`${body} ${expanded ? '' : 'line-clamp-4'}`}>{text}</p>
      {clipped && (
        <button
          type="button"
          className={`${button} -ml-2`}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </>
  )
}

function TaskActions({ memory, projectId, locked }: { memory: WorkingMemory; projectId: string; locked: boolean }) {
  const action = useAction()
  const createThread = useWorkbenchStore(s => s.createThread)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])
  const { text: draft, omitted } = buildTaskHandoff(memory)
  const skipped = omitted > 0 && (
    <span className={heading} title="不带入敏感信息、外部路径和工具报错">已略过 {omitted} 项</span>
  )
  if (!draft) return skipped || null
  return (
    <>
      <div className="-ml-2 mt-2 flex flex-wrap items-center gap-1">
        <button type="button" data-testid="task-copy" disabled={action.pending || copied || locked} className={button}
          onClick={() => void action.run('复制', async () => {
            await navigator.clipboard.writeText(draft)
            setCopied(true)
          })}>
          {copied ? '已复制' : action.label('复制交接')}
        </button>
        <button type="button" data-testid="task-handoff" disabled={action.pending || locked} className={button}
          title="带入同项目的新会话草稿"
          onClick={() => void action.run('接续', () => createThread(projectId, draft))}>
          {action.label('新建草稿')}
        </button>
        {skipped}
      </div>
      {action.error && <span role="alert" className={errorText}>{action.error}</span>}
    </>
  )
}

function CurrentTask() {
  const snapshot = useWorkbenchStore((s) => s.snapshot)
  const activeId = useWorkbenchStore((s) => s.activeThreadId)
  const compacting = useWorkbenchStore((s) => s.compactionState.active && s.compactionState.threadId === activeId)
  const [editing, setEditing] = useState(false)
  if (!snapshot || snapshot.thread.id !== activeId) return null
  const memory = snapshot.workingMemory
  const locked = snapshot.isRunning || compacting
  const groups = [
    { title: '已决定', lines: memory.decisions },
    { title: '已改文件', lines: memory.modifiedFiles },
    { title: '待解决', lines: memory.openQuestions },
  ]
  return (
    <section data-testid="working-memory-card" className="mb-5 border-b border-[var(--border-hairline)] pb-4">
      <div className="mb-2 flex min-h-7 items-center justify-between">
        <h3 className={heading}>当前任务</h3>
        {!editing && (
          <button
            type="button"
            data-testid="working-goal-edit"
            className={button}
            disabled={locked}
            title={locked ? '任务结束后可编辑' : '编辑任务'}
            onClick={() => setEditing(true)}
          >
            编辑任务
          </button>
        )}
      </div>
      {editing ? (
        <MemoryEditor kind="goal" memory={memory} locked={locked} onClose={() => setEditing(false)} />
      ) : (
        <MemoryText text={memory.goal || '尚未开始'} />
      )}
      {!editing && memory.nextStep && (
        <div className="mt-2">
          <p className={heading}>下一步</p>
          <MemoryText text={memory.nextStep} />
        </div>
      )}
      {groups.map(({ title, lines }) => {
        if (!lines.length) return null
        const groupClass = 'mt-2 text-[12px] text-[var(--text-secondary)] [overflow-wrap:anywhere]'
        const compact = lines.length <= 3 && lines.join('').length <= 140
        if (lines === memory.modifiedFiles && lines.length === 1 && compact) {
          return <p key={title} title={title} className={groupClass}>{lines[0]}</p>
        }
        return (
          <details key={title} open={compact} className={groupClass}>
            <summary className="cursor-pointer select-none">{title} · {lines.length}</summary>
            <ul className="mt-1 space-y-1 pl-3">
              {lines.map((line, i) => <li key={i}>{line}</li>)}
            </ul>
          </details>
        )
      })}
      {!editing && <TaskActions memory={memory} projectId={snapshot.thread.projectId} locked={locked} />}
    </section>
  )
}

type DeletedMemory = Pick<GlobalMemoryItem, 'id' | 'scope' | 'projectPath'> & { preview: string }

const useDeletedMemories = create<DeletedMemory[]>(() => [])

function forgetDeleted(entry: DeletedMemory) {
  useDeletedMemories.setState((list) => list.filter((item) => item !== entry), true)
}

function offerUndo(item: GlobalMemoryItem) {
  const { id, scope, projectPath } = item
  const entry = { id, scope, projectPath, preview: item.content.slice(0, 32) }
  useDeletedMemories.setState((list) => [entry, ...list.filter((prev) => prev.id !== id)], true)
  window.setTimeout(() => forgetDeleted(entry), 30_000)
}

function UndoRow({ entry }: { entry: DeletedMemory }) {
  const restore = useWorkbenchStore((s) => s.restoreGlobalMemory)
  const memoryError = useWorkbenchStore((s) => s.memoryError)
  const action = useAction()
  return (
    <div role="status" className="yw-popover-enter flex items-center gap-2 px-4 py-2 text-[12px]">
      <span className="min-w-0 flex-1 truncate">
        {action.error || `已删除 · ${entry.preview}`}
      </span>
      <button
        type="button"
        data-testid="memory-undo"
        className={button}
        disabled={action.pending || !!memoryError}
        onClick={() => void action.run('撤销', async () => {
          await restore(entry.id)
          forgetDeleted(entry)
        })}
      >
        {action.label('撤销')}
      </button>
    </div>
  )
}

function MemoryRow({ item, source, onEdit }: {
  item: GlobalMemoryItem
  source?: ThreadSummary
  onEdit?: () => void
}) {
  const approve = useWorkbenchStore((s) => s.approveGlobalMemory)
  const remove = useWorkbenchStore((s) => s.deleteGlobalMemory)
  const selectThread = useWorkbenchStore((s) => s.selectThread)
  const manageThread = useWorkbenchStore(s => s.manageThread)
  const activeId = useWorkbenchStore((s) => s.activeThreadId)
  const memoryError = useWorkbenchStore((s) => s.memoryError)
  const action = useAction()
  const disabled = !!memoryError || action.pending
  const pending = item.status === 'pending'
  return (
    <>
      <MemoryText text={item.content} />
      <div className="mt-1.5 flex flex-wrap items-center gap-x-1 text-[12px] text-[var(--text-secondary)]">
        <span>{item.scope === 'project' ? '本项目' : '全局'}</span>
        {pending && <span className="text-[var(--status-warn-fg)]">· 待确认</span>}
        {source && (
          <button
            type="button"
            data-testid="memory-source"
            title={source.title}
            className={button}
            disabled={action.pending || source.id === activeId}
            onClick={() => void action.run('打开', () => source.archivedAt ? manageThread(source.id, 'restore') : selectThread(source.id))}
          >
            {source.id === activeId ? '当前会话' : action.label(source.archivedAt ? '恢复来源' : '来源')}
          </button>
        )}
        <div className="ml-auto flex items-center">
          {pending && (
            <button
              type="button"
              data-testid="memory-confirm"
              className={button}
              disabled={disabled}
              onClick={() => void action.run('确认', () => approve(item.id))}
            >
              {action.label('确认')}
            </button>
          )}
          <button
            type="button"
            data-testid="memory-edit"
            className={button}
            disabled={disabled || !onEdit}
            onClick={onEdit}
          >
            编辑
          </button>
          <button
            type="button"
            data-testid="memory-delete"
            className={button}
            disabled={disabled}
            onClick={() => void action.run('删除', async () => {
              await remove(item.id)
              offerUndo(item)
            })}
          >
            {action.label('删除')}
          </button>
        </div>
      </div>
      {action.error && <p role="alert" className={errorText}>{action.error}</p>}
    </>
  )
}

function LongTermMemory({ projectPath }: { projectPath?: string }) {
  const memories = useWorkbenchStore((s) => s.globalMemories)
  const threads = useWorkbenchStore((s) => s.threads)
  const archived = useWorkbenchStore(s => s.archivedThreads)
  const byId = useMemo(() => new Map([...threads, ...archived].map(t => [t.id, t])), [threads, archived])
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | GlobalMemoryItem['scope']>('all')
  const [editingId, setEditingId] = useState<string | null>(null)
  const items = useMemo(() => memories
    .filter((item) => inScope(item, projectPath))
    .sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending')
      || b.updatedAt.localeCompare(a.updatedAt)), [memories, projectPath])
  const keyword = memoryKey(query).toLowerCase()
  const globalCount = items.filter(item => item.scope === 'global').length
  const projectCount = items.length - globalCount
  const mixed = globalCount > 0 && projectCount > 0
  const results = items.filter(item => item.id === editingId || (
    (!mixed || filter === 'all' || item.scope === filter) && (!keyword || memoryKey(item.content).toLowerCase().includes(keyword))
  ))
  const editing = editingId && results.some((item) => item.id === editingId)
  return (
    <section>
      <div className="mb-2 flex min-h-7 items-center justify-between gap-2">
        <h3 className={heading + ' shrink-0'}>长期记忆</h3>
        {mixed && (
          <select aria-label="筛选记忆" data-testid="memory-filter" className={button} value={filter}
            disabled={!!editing} onChange={e => {
              const selected = e.target.value
              setFilter(selected === 'project' || selected === 'global' ? selected : 'all')
            }}>
            <option value="all">全部 {items.length}</option>
            <option value="project">本项目 {projectCount}</option>
            <option value="global">全局 {globalCount}</option>
          </select>
        )}
        {(items.length >= 6 || !!query) && (
          <label className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-[var(--text-secondary)]">
            <IconSearch size={13} />
            <input
              type="search"
              aria-label="搜索记忆"
              data-testid="memory-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索记忆"
              className="min-w-0 flex-1 rounded-[5px] bg-transparent px-1 py-0.5 text-[12px]"
            />
          </label>
        )}
      </div>
      <MemoryEditor kind="add" items={items} hasProject={!!projectPath} onAdded={() => { setQuery(''); setFilter('all') }} />
      {keyword && !results.length && (
        <p className="py-5 text-center text-[12px] text-[var(--text-secondary)]">没有匹配的记忆</p>
      )}
      <ul>
        {results.map((item) => {
          const source = item.sourceSessionId ? byId.get(item.sourceSessionId) : undefined
          return (
            <li key={item.id} data-testid="global-memory-item" className="border-b border-[var(--border-hairline)] py-4">
              {editingId === item.id ? (
                <MemoryEditor kind="edit" item={item} items={items} onClose={() => setEditingId(null)} />
              ) : (
                <MemoryRow item={item} source={source} onEdit={editing ? undefined : () => setEditingId(item.id)} />
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function inScope(item: Pick<GlobalMemoryItem, 'scope' | 'projectPath'>, projectPath?: string) {
  return item.scope === 'global' || (!!projectPath && item.projectPath === projectPath)
}

export function MemoryPanel() {
  const activeId = useWorkbenchStore((s) => s.activeThreadId)
  const projectPath = useWorkbenchStore((s) => {
    const thread = s.threads.find((t) => t.id === s.activeThreadId)
    return s.projects.find((p) => p.id === thread?.projectId)?.path
  })
  const memoryError = useWorkbenchStore((s) => s.memoryError)
  const deleted = useDeletedMemories().filter((item) => inScope(item, projectPath))
  return (
    <>
      <div key={projectPath} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {memoryError && <p role="alert" className={`mb-3 [overflow-wrap:anywhere] ${errorText}`}>{memoryError}</p>}
        <CurrentTask key={activeId} />
        <LongTermMemory projectPath={projectPath} />
      </div>
      {deleted.length > 0 && (
        <div className="max-h-[30%] overflow-y-auto border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
          {deleted.map((entry) => <UndoRow key={entry.id} entry={entry} />)}
        </div>
      )}
    </>
  )
}
