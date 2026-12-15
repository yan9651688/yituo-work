import { BrandMark } from './BrandMark'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import type {
  AttachmentRef,
  RoutingMode,
  SkillDescriptor,
  SkillInvocationRef,
  ThinkingLevel,
  Vendor,
} from '@yituo-work/core'
import { requestsReadOnly } from '../../../packages/core/src/context'
import { formatUsdEstimate } from '../../shared/format'
import {
  matchSkillsByKeywords,
  searchSlashItems,
  toSkillInvocationRef,
} from '../../shared/skills-matcher'
import { useWorkbenchStore } from '../stores/workbench'
import {
  IconArrowUp,
  IconBolt,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconPaperclip,
  IconPlus,
  IconSearch,
  IconSlash,
  IconStop,
} from './Icons'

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

const EFFORT_LABELS: Record<ThinkingLevel, string> = {
  off: '关',
  low: '低',
  medium: '中',
  high: '高',
  max: '极高',
}

const EFFORT_ORDER: ThinkingLevel[] = ['off', 'low', 'medium', 'high', 'max']

function vendorDot(vendor?: Vendor): string {
  if (vendor === 'codex') return 'var(--vendor-codex)'
  if (vendor === 'claude') return 'var(--vendor-claude)'
  if (vendor === 'deepseek') return 'var(--vendor-deepseek)'
  if (vendor === 'other') return 'var(--vendor-other)'
  return 'var(--text-muted)'
}

function formatTriggerTokenTag(tokenLabel: string, tokenCount: number): string {
  const trimmed = tokenLabel.trim()
  if (tokenCount > 1) return trimmed
  if (trimmed === '默认令牌') return '默认'
  if (trimmed.startsWith('默认 · ')) {
    const rest = trimmed.slice('默认 · '.length).trim()
    return rest && rest.length <= 12 ? rest : '默认'
  }
  return trimmed.length <= 12 ? trimmed : '默认'
}

export function Composer({ empty }: { empty: boolean }) {
  const models = useWorkbenchStore((s) => s.models)
  const tokens = useWorkbenchStore((s) => s.tokens)
  const poolTopology = useWorkbenchStore((s) => s.poolTopology)
  const selectedModelId = useWorkbenchStore((s) => s.selectedModelId)
  const selectedTokenId = useWorkbenchStore((s) => s.selectedTokenId)
  const thinkingLevel = useWorkbenchStore((s) => s.thinkingLevel)
  const draft = useWorkbenchStore((s) => s.draft)
  const pendingAttachments = useWorkbenchStore((s) => s.pendingAttachments)
  const skills = useWorkbenchStore((s) => s.skills)
  const selectedSkills = useWorkbenchStore((s) => s.selectedSkills)
  const dismissedAutoSkillIds = useWorkbenchStore((s) => s.dismissedAutoSkillIds)
  const snapshot = useWorkbenchStore((s) => s.snapshot)
  const costEstimate = useWorkbenchStore((s) => s.costEstimate)
  const refiningCost = useWorkbenchStore((s) => s.refiningCost)
  const helperModel = useWorkbenchStore((s) => s.helperModel)
  const settings = useWorkbenchStore((s) => s.settings)

  const setDraft = useWorkbenchStore((s) => s.setDraft)
  const addAttachmentsFromPicker = useWorkbenchStore((s) => s.addAttachmentsFromPicker)
  const addAttachmentsFromPaths = useWorkbenchStore((s) => s.addAttachmentsFromPaths)
  const addAttachmentFromBuffer = useWorkbenchStore((s) => s.addAttachmentFromBuffer)
  const removePendingAttachment = useWorkbenchStore((s) => s.removePendingAttachment)
  const attachSkill = useWorkbenchStore((s) => s.attachSkill)
  const removeSelectedSkill = useWorkbenchStore((s) => s.removeSelectedSkill)
  const dismissAutoSkill = useWorkbenchStore((s) => s.dismissAutoSkill)
  const executeActionCommand = useWorkbenchStore((s) => s.executeActionCommand)
  const selectModel = useWorkbenchStore((s) => s.selectModel)
  const setRoutingMode = useWorkbenchStore((s) => s.setRoutingMode)
  const setThinkingLevel = useWorkbenchStore((s) => s.setThinkingLevel)
  const sendPrompt = useWorkbenchStore((s) => s.sendPrompt)
  const abortThread = useWorkbenchStore((s) => s.abortThread)
  const refreshCostEstimate = useWorkbenchStore((s) => s.refreshCostEstimate)
  const openSettings = useWorkbenchStore((s) => s.openSettings)

  const [modelPopOpen, setModelPopOpen] = useState(false)
  const [effortPopOpen, setEffortPopOpen] = useState(false)
  const [costPopOpen, setCostPopOpen] = useState(false)
  const [slashManualOpen, setSlashManualOpen] = useState(false)
  const [slashDismissedDraft, setSlashDismissedDraft] = useState<string | null>(null)
  const [slashQueryManual, setSlashQueryManual] = useState('')
  const [slashActiveIdx, setSlashActiveIdx] = useState(0)
  const [query, setQuery] = useState('')
  const [isDragOver, setIsDragOver] = useState(false)
  const dragDepthRef = useRef(0)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const anchorRef = useRef<HTMLDivElement>(null)
  const initialTop = useRef<number | null>(null)
  const compacting = useWorkbenchStore(s => s.compactionState.active && s.compactionState.threadId === s.activeThreadId)
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([])

  const activeModel = useMemo(
    () =>
      models.find((m) => m.id === selectedModelId && m.tokenId === selectedTokenId),
    [models, selectedModelId, selectedTokenId],
  )

  // 实时检测前导 `/...` 命令输入与选项 A 关键词自动命中 Skill
  const inlineSlashMatch = useMemo(() => {
    const m = draft.match(/^\/([^\s\n]*)$/)
    return m ? m[1]! : null
  }, [draft])

  const slashMenuOpen =
    slashManualOpen || (inlineSlashMatch !== null && slashDismissedDraft !== draft)
  const effectiveSlashQuery = slashManualOpen ? slashQueryManual : (inlineSlashMatch ?? '')

  const filteredSlashItems = useMemo(
    () => searchSlashItems(effectiveSlashQuery, skills),
    [effectiveSlashQuery, skills],
  )

  const groupedSlashSections = useMemo(() => {
    if (effectiveSlashQuery.trim()) {
      return [{ key: 'results', label: '', items: filteredSlashItems }]
    }
    const groups: Array<{ key: string; label: string; items: SkillDescriptor[] }> = [
      {
        key: 'pstack',
        label: 'Pstack',
        items: filteredSlashItems.filter((i) => i.source === 'pstack'),
      },
      {
        key: 'skills',
        label: '热门 Skill',
        items: filteredSlashItems.filter(
          (i) => i.source === 'builtin-skill' || i.source === 'workspace' || i.source === 'user',
        ),
      },
      {
        key: 'actions',
        label: '工作台',
        items: filteredSlashItems.filter((i) => i.source === 'builtin-action'),
      },
    ]
    return groups.filter((g) => g.items.length > 0)
  }, [effectiveSlashQuery, filteredSlashItems])

  const flatSlashItems = useMemo(
    () => groupedSlashSections.flatMap((g) => g.items),
    [groupedSlashSections],
  )

  const autoMatchedSkills = useMemo(() => {
    const exclude = new Set<string>([
      ...selectedSkills.map((s) => s.id),
      ...dismissedAutoSkillIds,
    ])
    return matchSkillsByKeywords(draft, skills, { excludeIds: exclude, maxMatches: 2 })
  }, [draft, skills, selectedSkills, dismissedAutoSkillIds])

  const activeSkillChips: SkillInvocationRef[] = useMemo(() => {
    const list: SkillInvocationRef[] = []
    for (const s of selectedSkills) {
      if (skills.some((item) => item.id === s.id && item.enabled)) {
        list.push(s)
      }
    }
    for (const m of autoMatchedSkills) {
      list.push(toSkillInvocationRef(m.skill, 'keyword', m.matchedKeyword))
    }
    return list
  }, [selectedSkills, autoMatchedSkills, skills])

  const activeSkillSignature = activeSkillChips.map((s) => s.id).join(',')

  useEffect(() => {
    setSlashActiveIdx(0)
  }, [effectiveSlashQuery, slashMenuOpen])

  useEffect(() => {
    if (!slashMenuOpen) return
    const target = slashItemRefs.current[slashActiveIdx]
    target?.scrollIntoView({ block: 'nearest' })
  }, [slashActiveIdx, slashMenuOpen])

  // 草稿、附件与命中 Skill 变更防抖刷新 0ms 本地单次成本预估
  useEffect(() => {
    const timer = setTimeout(() => {
      void refreshCostEstimate(false)
    }, 120)
    return () => clearTimeout(timer)
  }, [draft, pendingAttachments, activeSkillSignature, selectedModelId, selectedTokenId, refreshCostEstimate])

  // 点击外部或按 Esc 收起弹层
  useEffect(() => {
    const onDocClick = (e: MouseEvent): void => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setModelPopOpen(false)
        setEffortPopOpen(false)
        setCostPopOpen(false)
        setSlashManualOpen(false)
        if (inlineSlashMatch !== null) setSlashDismissedDraft(draft)
      }
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setModelPopOpen(false)
        setEffortPopOpen(false)
        setCostPopOpen(false)
        setSlashManualOpen(false)
        if (inlineSlashMatch !== null) setSlashDismissedDraft(draft)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [draft, inlineSlashMatch])

  const handleSelectSlashItem = (item: SkillDescriptor): void => {
    setSlashManualOpen(false)
    setSlashQueryManual('')
    setSlashDismissedDraft(null)

    if (item.kind === 'action') {
      if (inlineSlashMatch !== null) {
        setDraft('')
      }
      void executeActionCommand(item.command)
      return
    }

    attachSkill(item, 'slash')
    if (inlineSlashMatch !== null) {
      setDraft('')
    }
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const groupedModels = useMemo(() => {
    const q = query.trim().toLowerCase()
    const vendors: Array<{ key: Vendor; label: string }> = [
      { key: 'codex', label: 'Codex' },
      { key: 'claude', label: 'Claude' },
      { key: 'deepseek', label: 'DeepSeek' },
      { key: 'other', label: '其他模型' },
    ]
    return vendors
      .map((v) => ({
        ...v,
        items: models.filter(
          (m) =>
            m.vendor === v.key &&
            (!q || m.id.toLowerCase().includes(q) || m.tokenLabel.toLowerCase().includes(q)),
        ),
      }))
      .filter((g) => g.items.length > 0)
  }, [models, query])

  const routingMode = useWorkbenchStore(s => s.routingMode)
  const isRunning = Boolean(snapshot?.isRunning)
  const readOnly = useMemo(() => requestsReadOnly(draft), [draft])
  const canSend = !compacting && Boolean((draft.trim() || pendingAttachments.length > 0 || activeSkillChips.length > 0) && activeModel)
  const hasImageAttachment = pendingAttachments.some((a) => a.kind === 'image')
  const needsVisionFallback = Boolean(hasImageAttachment && activeModel && !activeModel.supportsVision && (routingMode === 'manual' || !poolTopology.visionFallback))
  const fallbackVisionModel = useMemo(
    () => (needsVisionFallback ? models.find((m) => m.supportsVision) ?? null : null),
    [needsVisionFallback, models],
  )
  const tokenTag = activeModel ? formatTriggerTokenTag(activeModel.tokenLabel, tokens.length) : ''
  const brainModel = poolTopology.brain ?? activeModel

  useLayoutEffect(() => {
    const input = textareaRef.current
    if (!input) return
    input.style.height = 'auto'
    input.style.height = Math.min(input.scrollHeight, 180) + 'px'
  }, [draft])

  useLayoutEffect(() => {
    const el = anchorRef.current
    if (!el) return
    if (empty) {
      initialTop.current = el.getBoundingClientRect().top
    } else if (initialTop.current !== null) {
      const from = initialTop.current - el.getBoundingClientRect().top
      initialTop.current = null
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        el.animate([{ transform: 'translateY(' + from + 'px)' }, { transform: 'none' }], {
          duration: 220, easing: getComputedStyle(el).getPropertyValue('--ease-apple').trim(),
        })
      }
    }
  }, [empty, draft])

  useLayoutEffect(() => {
    const el = anchorRef.current
    if (!el || !(modelPopOpen || slashMenuOpen || costPopOpen)) return
    const resize = () => {
      const top = el.getBoundingClientRect().top
      el.style.setProperty('--menu-height', Math.max(160, top - 64) + 'px')
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    window.addEventListener('resize', resize)
    return () => {
      window.removeEventListener('resize', resize)
      observer.disconnect()
    }
  }, [modelPopOpen, slashMenuOpen, costPopOpen, empty])

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const items = Array.from(e.clipboardData?.items ?? [])
    const imageItems = items.filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    if (imageItems.length === 0) return
    e.preventDefault()
    for (const item of imageItems) {
      const file = item.getAsFile()
      if (!file) continue
      void file.arrayBuffer().then((buf) => {
        const ext = (file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png'
        const name = file.name && file.name !== 'image.png' ? file.name : `粘贴图片-${Date.now()}.${ext}`
        return addAttachmentFromBuffer({
          name,
          mimeType: file.type || 'image/png',
          bytes: new Uint8Array(buf),
        })
      })
    }
  }

  const handleDragEnter = (e: DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  const handleDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!isDragOver) setIsDragOver(true)
  }

  const handleDragLeave = (e: DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDragOver(false)
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDragOver(false)
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (files.length === 0) return
    const paths: string[] = []
    const fallbackImages: File[] = []
    for (const file of files) {
      let filePath = ''
      try {
        filePath = window.yituoWork.getPathForFile?.(file) ?? ''
      } catch {
        filePath = ''
      }
      if (filePath) {
        paths.push(filePath)
      } else if (file.type.startsWith('image/')) {
        fallbackImages.push(file)
      }
    }
    if (paths.length > 0) {
      void addAttachmentsFromPaths(paths)
    }
    for (const img of fallbackImages) {
      void img.arrayBuffer().then((buf) =>
        addAttachmentFromBuffer({
          name: img.name || `图片-${Date.now()}.png`,
          mimeType: img.type || 'image/png',
          bytes: new Uint8Array(buf),
        }),
      )
    }
  }

  return (
    <div ref={wrapperRef} className="yw-composer relative shrink-0 px-4 pt-2 pb-5 lg:px-6">
      {empty && (
        <div className="yw-start mb-6 flex flex-col items-center gap-3" data-covered={modelPopOpen || costPopOpen || slashMenuOpen}>
          <BrandMark size={36} />
          <h2 className="m-0 text-[24px] font-medium tracking-[-0.025em]">开始新任务</h2>
        </div>
      )}
      <div ref={anchorRef} className="yw-anchor relative mx-auto max-w-[740px]">
        {/* 类 Antigravity 斜杠命令与热门 Skill 弹层 */}
        {slashMenuOpen && (
          <div
            data-testid="slash-menu"
            className="yw-menu yw-popover-enter absolute bottom-full left-0 z-30 mb-2.5 w-full max-w-[540px] overflow-hidden rounded-[14px]"
            style={{
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-popover)',
            }}
          >
            {slashManualOpen && (
              <div
                className="flex items-center gap-2 px-3 py-2"
                style={{ borderBottom: '1px solid var(--border-hairline)' }}
              >
                <IconSearch size={13.5} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
                <input
                  type="text"
                  data-testid="input-slash-search"
                  value={slashQueryManual}
                  onChange={(e) => setSlashQueryManual(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'ArrowDown' && flatSlashItems.length > 0) {
                      e.preventDefault()
                      setSlashActiveIdx((idx) => (idx + 1) % flatSlashItems.length)
                    } else if (e.key === 'ArrowUp' && flatSlashItems.length > 0) {
                      e.preventDefault()
                      setSlashActiveIdx((idx) => (idx - 1 + flatSlashItems.length) % flatSlashItems.length)
                    } else if ((e.key === 'Enter' || e.key === 'Tab') && flatSlashItems[slashActiveIdx]) {
                      e.preventDefault()
                      handleSelectSlashItem(flatSlashItems[slashActiveIdx]!)
                    }
                  }}
                  placeholder="搜索命令或技能..."
                  autoFocus
                  className="w-full bg-transparent text-[12.5px] outline-none"
                  style={{ color: 'var(--text-primary)', border: 'none' }}
                />
                <button
                  type="button"
                  onClick={() => {
                    setSlashManualOpen(false)
                    openSettings('plugins')
                  }}
                  className="yw-transition yw-ghost-muted shrink-0 cursor-pointer rounded-[6px] px-2 py-0.5 text-[11px]"
                >
                  管理
                </button>
              </div>
            )}

            <div className="max-h-[320px] overflow-y-auto p-1.5">
              {flatSlashItems.length === 0 ? (
                <div className="px-3 py-6 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  无匹配命令或技能
                </div>
              ) : (
                (() => {
                  let flatCursor = -1
                  return groupedSlashSections.map((section) => (
                    <div key={section.key} className="mb-1 last:mb-0">
                      {section.label && (
                        <div
                          className="flex items-center justify-between px-2.5 pt-1.5 pb-1 text-[11px] font-medium"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <span>{section.label}</span>
                        </div>
                      )}
                      {section.items.map((item) => {
                        flatCursor += 1
                        const idx = flatCursor
                        const active = idx === slashActiveIdx
                        const isSkill = item.kind === 'skill'
                        return (
                          <button
                            key={item.id}
                            ref={(el) => {
                              slashItemRefs.current[idx] = el
                            }}
                            type="button"
                            data-testid={`slash-item-${item.command}`}
                            data-active={active ? 'true' : 'false'}
                            onMouseEnter={() => setSlashActiveIdx(idx)}
                            onMouseDown={(e) => {
                              e.preventDefault()
                              handleSelectSlashItem(item)
                            }}
                            className="yw-transition yw-sidebar-item flex w-full cursor-pointer flex-col gap-0.5 rounded-[9px] px-2.5 py-2 text-left"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                {isSkill && (
                                  <IconBolt
                                    size={12}
                                    className="shrink-0"
                                    style={{ color: 'var(--skill-accent-fg)' }}
                                  />
                                )}
                                <span
                                  className="shrink-0 font-mono text-[12.5px] font-medium"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  /{item.command}
                                </span>
                                {item.name && item.name.toLowerCase() !== item.command.toLowerCase() && (
                                  <span
                                    className="truncate text-[12px]"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    {item.name}
                                  </span>
                                )}
                              </div>

                              <div className="flex shrink-0 items-center gap-1.5">
                                {isSkill && item.triggers.length > 0 && (
                                  <span
                                    className="hidden max-w-[140px] truncate text-[10.5px] sm:inline"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    关键词：{item.triggers.slice(0, 2).join(' / ')}
                                  </span>
                                )}
                                <span
                                  className="rounded-[5px] px-1.5 py-[1px] text-[10.5px]"
                                  style={{
                                    background: isSkill ? 'var(--skill-accent-bg)' : 'var(--bg-hover)',
                                    color: isSkill ? 'var(--skill-accent-fg)' : 'var(--text-muted)',
                                  }}
                                >
                                  {item.pluginName}
                                </span>
                              </div>
                            </div>
                            <div
                              data-testid={`slash-desc-${item.command}`}
                              className="truncate text-[11.5px] leading-[1.4]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {item.oneLiner}
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  ))
                })()
              )}
            </div>
          </div>
        )}

        {/* 单列分组模型与令牌切换浮层 */}
        {modelPopOpen && (
          <div
            data-testid="model-popover"
            className="yw-menu yw-popover-enter absolute bottom-full left-0 z-30 mb-2.5 w-[388px] max-w-full overflow-hidden rounded-[14px]"
            style={{
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-popover)',
            }}
          >

            <div
              className="flex flex-col gap-2 px-3 py-2.5"
              style={{
                background: 'var(--bg-canvas)',
                borderBottom: '1px solid var(--border-hairline)',
              }}
            >
              <div className="yw-segmented grid grid-cols-3 gap-0.5">
                {(
                  [
                    ['manual', '手动'],
                    ['auto', '智能调度'],
                    ['brain-collab', '主导协作'],
                  ] as Array<[RoutingMode, string]>
                ).map(([modeKey, modeLabel]) => (
                  <button
                    key={modeKey}
                    type="button"
                    disabled={isRunning || compacting}
                    data-testid={`routing-mode-${modeKey}`}
                    data-active={routingMode === modeKey ? 'true' : 'false'}
                    onClick={() => void setRoutingMode(modeKey)}
                    className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-2 py-1 text-[11.5px]"
                  >
                    {modeLabel}
                  </button>
                ))}
              </div>

              {routingMode !== 'manual' && brainModel && (
                <div
                  data-testid="routing-topology-summary"
                  className="flex items-center justify-between gap-2 text-[11px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <div className="flex min-w-0 items-center gap-1.5 truncate">
                    <IconBolt size={11.5} className="shrink-0" style={{ color: 'var(--skill-accent-fg)' }} />
                    <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>
                      主模型
                    </span>
                    <span className="truncate font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {brainModel.id}
                    </span>
                    {poolTopology.worker && poolTopology.worker.id !== brainModel.id && (
                      <>
                        <span style={{ color: 'var(--text-muted)' }}>→</span>
                        <span className="truncate font-mono">{poolTopology.worker.id}</span>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    data-testid="btn-config-brain"
                    onClick={() => {
                      setModelPopOpen(false)
                      openSettings('tokens')
                    }}
                    className="yw-transition yw-ghost-muted shrink-0 cursor-pointer rounded-[5px] px-1.5 py-0.5 text-[11px]"
                  >
                    指定主模型
                  </button>
                </div>
              )}
            </div>

            <div
              className="flex items-center gap-2 px-3 py-2"
              style={{ borderBottom: '1px solid var(--border-hairline)' }}
            >
              <IconSearch size={13.5} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索模型或令牌..."
                autoFocus
                className="w-full bg-transparent text-[12.5px] outline-none"
                style={{ color: 'var(--text-primary)', border: 'none' }}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="清空搜索"
                  className="yw-transition yw-ghost-muted inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px]"
                >
                  <IconClose size={11} />
                </button>
              )}
            </div>

            <div className="max-h-[280px] overflow-y-auto p-1.5">
              {groupedModels.length === 0 ? (
                <div className="px-3 py-6 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  无匹配模型
                </div>
              ) : (
                groupedModels.map((group) => (
                  <div key={group.key} className="mb-1">
                    <div
                      className="flex items-center gap-1.5 px-2.5 pt-2 pb-1 text-[11px] font-medium"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span className="h-[6px] w-[6px] rounded-full" style={{ background: vendorDot(group.key) }} />
                      <span>{group.label}</span>
                    </div>
                    {group.items.map((m) => {
                      const selected = routingMode === 'manual' && m.id === activeModel?.id && m.tokenId === activeModel?.tokenId
                      return (
                        <button
                          key={`${m.tokenId}:${m.id}`}
                          type="button"
                          data-testid={`model-opt-${m.id}`}
                          data-active={selected ? 'true' : 'false'}
                          onClick={() => {
                            setModelPopOpen(false)
                            void selectModel(m.id, m.tokenId)
                          }}
                          className="yw-transition yw-sidebar-item flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          <span className="min-w-0 truncate font-mono text-[12px]" style={{ fontWeight: selected ? 500 : 400 }}>
                            {m.id}
                          </span>
                          <span className="flex shrink-0 items-center gap-2">
                            <span
                              className="max-w-[120px] truncate rounded-[5px] px-1.5 py-[1px] text-[10.5px]"
                              style={{
                                background: 'var(--bg-hover)',
                                color: 'var(--text-muted)',
                              }}
                              title={m.tokenLabel}
                            >
                              {m.tokenLabel}
                            </span>
                            <span className="inline-flex w-3.5 items-center justify-center" style={{ color: 'var(--text-primary)' }}>
                              {selected ? <IconCheck size={13} /> : null}
                            </span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ))
              )}
            </div>

            <div
              className="flex items-center justify-between gap-2 px-2.5 py-2"
              style={{ borderTop: '1px solid var(--border-hairline)', background: 'var(--bg-canvas)' }}
            >
              <span className="truncate text-[11.5px] text-[var(--text-secondary)]">
                {routingMode === 'manual' ? '仅用所选模型' : routingMode === 'auto' ? '按任务选择已连接的模型' : '主模型可委派给已连接的模型'}
              </span>
              <button
                type="button"
                data-testid="btn-add-token-shortcut"
                onClick={() => {
                  setModelPopOpen(false)
                  openSettings('tokens')
                }}
                className="yw-transition yw-ghost inline-flex cursor-pointer items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px]"
              >
                <IconPlus size={12} />
                <span>添加令牌</span>
              </button>
            </div>
          </div>
        )}

        {/* 单次成本预估明细浮层 */}
        {costPopOpen && costEstimate && (
          <div
            data-testid="cost-popover"
            className="yw-estimate yw-popover-enter absolute right-0 bottom-full z-30 mb-2.5 w-[316px] max-w-full rounded-[14px] p-4"
            style={{
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-popover)',
            }}
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                执行预估
              </span>
              <span
                className="rounded-[6px] px-2 py-0.5 text-[11px]"
                style={{
                  background: costEstimate.isColdCache ? 'var(--status-warn-bg)' : 'var(--bg-subtle)',
                  color: costEstimate.isColdCache ? 'var(--status-warn-fg)' : 'var(--text-secondary)',
                }}
              >
                {costEstimate.isColdCache ? '切换模型' : costEstimate.estimatedCachedTokens ? '预计复用' : '未计缓存'}
              </span>
            </div>

            <div className="mb-3.5 flex flex-col gap-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              <div className="flex justify-between">
                <span className="min-w-0 truncate" title={costEstimate.modelId}>{costEstimate.modelId}</span>
                <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                  {formatUsdEstimate(costEstimate.singleTurnUsd)}
                </span>
              </div>
              <div className="flex justify-between">
                <span>预计 {costEstimate.estimatedTurns} 轮{routingMode === 'manual' ? '' : '，不含调度'}</span>
                <span className="font-mono">{formatUsdEstimate(costEstimate.taskTotalUsd)}</span>
              </div>
              <div className="flex justify-between text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                <span>输入 / 缓存 / 输出</span>
                <span className="font-mono">
                  {costEstimate.estimatedInputTokens} / {costEstimate.estimatedCachedTokens} / {costEstimate.estimatedOutputTokens}
                </span>
              </div>
              <div className="flex justify-between text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                <span>计费归属</span>
                <span>
                  {costEstimate.tokenLabel}{costEstimate.priceSource === 'live-pricing'
                    ? '（×' + costEstimate.groupRatio + '）' : ' · 参考价'}
                </span>
              </div>
              {costEstimate.reason && (
                <div className="pt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  评估：{costEstimate.reason}
                </div>
              )}
            </div>

            {costEstimate.cheapAlternative && (
              <div
                className="mb-3 flex items-center justify-between gap-2 rounded-[10px] px-3 py-2 text-[11.5px]"
                style={{ background: 'var(--bg-canvas)', border: '1px solid var(--border-hairline)' }}
              >
                <div className="min-w-0">
                  <div className="truncate font-mono" style={{ color: 'var(--text-primary)' }}>
                    {costEstimate.cheapAlternative.modelId}
                  </div>
                  <div style={{ color: 'var(--text-muted)' }}>
                    约 {formatUsdEstimate(costEstimate.cheapAlternative.singleTurnUsd)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const alt = models.find(m => m.id === costEstimate.cheapAlternative!.modelId && m.tokenId === costEstimate.cheapAlternative!.tokenId)
                    if (alt) {
                      setCostPopOpen(false)
                      void selectModel(alt.id, alt.tokenId)
                    }
                  }}
                  className="yw-transition yw-btn-secondary shrink-0 cursor-pointer rounded-[7px] px-2.5 py-1 text-[11.5px] font-medium"
                >
                  切换
                </button>
              </div>
            )}

            {helperModel && (
              <button
                type="button"
                data-testid="btn-refine-cost"
                disabled={refiningCost}
                onClick={() => void refreshCostEstimate(true)}
                className="yw-transition yw-btn-primary w-full cursor-pointer rounded-[9px] px-3 py-2 text-[12px] font-medium disabled:opacity-50"
              >
                {refiningCost ? '精估中…' : (
                  <span className="block truncate" title={helperModel.id + ' · ' + helperModel.tokenLabel}>
                    用 {helperModel.id}{models.some(m => m.id === helperModel.id && m.tokenId !== helperModel.tokenId)
                      ? ' · ' + helperModel.tokenLabel : ''} 精估
                  </span>
                )}
              </button>
            )}
          </div>
        )}

        {/* 主悬浮输入盒 */}
        <div
          data-drag={isDragOver ? 'true' : 'false'}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className="yw-transition yw-composer-shell rounded-[20px] px-4 pt-3.5 pb-2.5"
        >
          {/* 待发送附件条 */}
          {pendingAttachments.length > 0 && (
            <div
              data-testid="pending-attachments"
              className="mb-2.5 flex items-center gap-2 overflow-x-auto pb-0.5"
            >
              {pendingAttachments.map((att) =>
                att.kind === 'image' ? (
                  <div
                    key={att.id}
                    data-testid={`pending-attachment-${att.id}`}
                    className="yw-popover-enter relative flex h-[46px] shrink-0 items-center gap-2 rounded-[10px] py-1 pr-6 pl-1.5"
                    style={{
                      background: 'var(--bg-canvas)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    {att.previewUrl ? (
                      <img
                        src={att.previewUrl}
                        alt={att.name}
                        draggable={false}
                        className="h-9 w-9 shrink-0 rounded-[6px] object-cover"
                        style={{ border: '1px solid var(--border-hairline)' }}
                      />
                    ) : (
                      <span
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[6px] font-mono text-[10px] font-medium"
                        style={{ background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
                      >
                        IMG
                      </span>
                    )}
                    <div className="min-w-0 max-w-[116px]">
                      <div
                        className="truncate text-[11.5px] font-medium leading-[1.3]"
                        style={{ color: 'var(--text-primary)' }}
                        title={att.name}
                      >
                        {att.name}
                      </div>
                      <div
                        className="truncate text-[10.5px] leading-[1.3]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {formatAttachmentSize(att.sizeBytes)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => removePendingAttachment(att.id)}
                      aria-label={`移除 ${att.name}`}
                      title="移除"
                      className="yw-transition absolute top-1 right-1 flex h-4 w-4 cursor-pointer items-center justify-center rounded-full"
                      style={{
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border-hairline)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <IconClose size={9.5} />
                    </button>
                  </div>
                ) : (
                  <div
                    key={att.id}
                    data-testid={`pending-attachment-${att.id}`}
                    className="yw-popover-enter relative flex h-[46px] shrink-0 items-center gap-2 rounded-[10px] py-1 pr-6 pl-2"
                    style={{
                      background: 'var(--bg-canvas)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <span
                      className="inline-flex h-7 min-w-[30px] shrink-0 items-center justify-center rounded-[6px] px-1.5 font-mono text-[10px] font-medium"
                      style={{
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border-hairline)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {attachmentBadge(att)}
                    </span>
                    <div className="min-w-0 max-w-[132px]">
                      <div
                        className="truncate text-[11.5px] font-medium leading-[1.3]"
                        style={{ color: 'var(--text-primary)' }}
                        title={att.name}
                      >
                        {att.name}
                      </div>
                      <div
                        className="truncate text-[10.5px] leading-[1.3]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {attachmentMeta(att)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => removePendingAttachment(att.id)}
                      aria-label={`移除 ${att.name}`}
                      title="移除"
                      className="yw-transition absolute top-1 right-1 flex h-4 w-4 cursor-pointer items-center justify-center rounded-full"
                      style={{
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border-hairline)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <IconClose size={9.5} />
                    </button>
                  </div>
                ),
              )}
            </div>
          )}

          {(readOnly || activeSkillChips.length > 0) && (
            <div
              data-testid="active-skills-bar"
              className="mb-2 flex flex-wrap items-center gap-1.5"
            >
              {readOnly && (
                <span className="yw-popover-enter yw-cmd-chip rounded-[8px] px-2 py-1 text-[11.5px]" role="status"
                  data-testid="readonly-scope" title="本轮仅可读取文件">
                  只读
                </span>
              )}
              {activeSkillChips.map((chip) => {
                const isSkill =
                  chip.source === 'builtin-skill' ||
                  chip.source === 'workspace' ||
                  chip.source === 'user'
                const isAuto = chip.triggerMode === 'keyword'
                return (
                  <span
                    key={chip.id}
                    data-testid={`active-skill-chip-${chip.command}`}
                    data-trigger-mode={chip.triggerMode}
                    className={`yw-popover-enter ${isSkill ? 'yw-skill-chip' : 'yw-cmd-chip'} inline-flex max-w-full items-center gap-1.5 rounded-[8px] py-1 pr-1.5 pl-2 text-[11.5px]`}
                  >
                    {isSkill && <IconBolt size={12} className="shrink-0" />}
                    <span className="font-mono font-medium">/{chip.command}</span>
                    {chip.name && chip.name.toLowerCase() !== chip.command.toLowerCase() && (
                      <span className="truncate font-medium">{chip.name}</span>
                    )}
                    {isAuto && chip.matchedKeyword && (
                      <span
                        data-testid={`skill-trigger-badge-${chip.command}`}
                        className="shrink-0 rounded-[4px] px-1 py-[0.5px] text-[10.5px] opacity-85"
                        style={{ background: 'var(--bg-surface)' }}
                      >
                        “{chip.matchedKeyword}”触发
                      </span>
                    )}
                    <button
                      type="button"
                      data-testid={`btn-remove-skill-${chip.command}`}
                      aria-label={`取消 ${chip.name}`}
                      title="取消"
                      onClick={() => {
                        if (isAuto) dismissAutoSkill(chip.id)
                        else removeSelectedSkill(chip.id)
                      }}
                      className="yw-transition inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full bg-transparent opacity-70 hover:opacity-100"
                      style={{ border: 'none', color: 'inherit' }}
                    >
                      <IconClose size={10} />
                    </button>
                  </span>
                )
              })}
            </div>
          )}

          {/* 无视觉模型贴图就近提醒 */}
          {needsVisionFallback && (
            <div
              data-testid="vision-warning"
              className="yw-popover-enter mb-2.5 flex items-center justify-between gap-2 rounded-[9px] px-3 py-1.5 text-[12px]"
              style={{
                background: 'var(--status-warn-bg)',
                color: 'var(--status-warn-fg)',
              }}
            >
              <span className="truncate">当前模型不支持看图</span>
              {fallbackVisionModel && (
                <button
                  type="button"
                  data-testid="btn-switch-vision-model"
                  onClick={() => void selectModel(fallbackVisionModel.id, fallbackVisionModel.tokenId)}
                  className="yw-transition shrink-0 cursor-pointer whitespace-nowrap rounded-[6px] px-2 py-0.5 font-mono text-[11px] font-medium"
                  style={{
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                >
                  切换至 {fallbackVisionModel.id}
                </button>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            data-testid="composer-input"
            value={draft}
            onChange={(e) => {
              const next = e.target.value
              if (slashDismissedDraft !== null && next !== slashDismissedDraft) {
                setSlashDismissedDraft(null)
              }
              setDraft(next)
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (slashMenuOpen && flatSlashItems.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setSlashActiveIdx((idx) => (idx + 1) % flatSlashItems.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSlashActiveIdx((idx) => (idx - 1 + flatSlashItems.length) % flatSlashItems.length)
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  const picked = flatSlashItems[slashActiveIdx]
                  if (picked) handleSelectSlashItem(picked)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setSlashManualOpen(false)
                  setSlashDismissedDraft(draft)
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void sendPrompt()
              }
            }}
            aria-label="任务输入"
            placeholder="输入任务，或按 / 选技能"
            rows={2}
            className="w-full resize-none bg-transparent text-[14px] font-normal leading-[1.6] outline-none"
            style={{
              color: 'var(--text-primary)',
              border: 'none',
              maxHeight: '180px',
            }}
          />

          {/* 底部零边框幽灵操作条 */}
          <div className="yw-composer-bar mt-2 flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1.5">
            {/* 左下：回形针 + 模型选择器 + 推理档位 */}
            <div className="flex min-w-0 max-w-full items-center gap-0.5">
              <button
                type="button"
                data-testid="btn-attach-file"
                title="添加附件"
                aria-label="添加附件"
                onClick={() => void addAttachmentsFromPicker()}
                className="yw-transition yw-ghost inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[8px]"
              >
                <IconPaperclip size={15} />
              </button>

              <button
                type="button"
                data-testid="btn-slash-menu"
                data-active={slashMenuOpen ? 'true' : 'false'}
                title="命令与技能（/）"
                aria-label="命令与技能"
                onClick={() => {
                  setModelPopOpen(false)
                  setEffortPopOpen(false)
                  setCostPopOpen(false)
                  setSlashQueryManual('')
                  setSlashManualOpen((v) => !v)
                }}
                className="yw-transition yw-ghost inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[8px]"
              >
                <IconSlash size={15} />
              </button>

              <button
                type="button"
                data-testid="btn-model-trigger"
                disabled={isRunning || compacting}
                aria-expanded={modelPopOpen}
                data-active={modelPopOpen ? 'true' : 'false'}
                onClick={() => {
                  setCostPopOpen(false)
                  setEffortPopOpen(false)
                  setModelPopOpen((v) => !v)
                }}
                title={
                  routingMode !== 'manual' && brainModel
                    ? `${routingMode === 'brain-collab' ? '主导协作' : '智能调度'} · 主模型 ${brainModel.id}`
                    : activeModel
                      ? `${activeModel.id} · ${activeModel.tokenLabel}`
                      : '选择模型'
                }
                className="yw-transition yw-ghost inline-flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[8px] px-2 text-[12px]"
              >
                {routingMode !== 'manual' ? (
                  <IconBolt size={12.5} className="shrink-0" style={{ color: 'var(--skill-accent-fg)' }} />
                ) : (
                  <span
                    className="h-[6.5px] w-[6.5px] shrink-0 rounded-full"
                    style={{ background: vendorDot(activeModel?.vendor) }}
                  />
                )}
                <span
                  className="max-w-[180px] shrink-0 truncate text-left font-mono text-[12px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {routingMode === 'brain-collab'
                    ? '主导协作'
                    : routingMode === 'auto'
                      ? '智能调度'
                      : activeModel?.id || '选择模型'}
                </span>
                {routingMode !== 'manual' && brainModel ? (
                  <span
                    className="yw-trigger-token-tag min-w-0 max-w-[128px] truncate font-mono text-[11px] font-normal"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    · {brainModel.id}
                  </span>
                ) : (
                  activeModel &&
                  tokenTag && (
                    <span
                      className="yw-trigger-token-tag min-w-0 max-w-[88px] truncate text-[11px] font-normal"
                      style={{
                        color: 'var(--text-muted)',
                        opacity: tokens.length <= 1 ? 0.78 : 0.95,
                      }}
                    >
                      · {tokenTag}
                    </span>
                  )
                )}
                <IconChevronDown
                  size={12}
                  className="yw-transition shrink-0"
                  style={{
                    color: 'var(--text-muted)',
                    transform: modelPopOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                  }}
                />
              </button>

              {routingMode === 'manual' && activeModel?.supportsReasoning && <div className="relative shrink-0">
                <button
                  type="button"
                  disabled={isRunning || compacting}
                  data-testid="btn-thinking-trigger"
                  data-active={effortPopOpen ? 'true' : 'false'}
                  onClick={() => {
                    setModelPopOpen(false)
                    setCostPopOpen(false)
                    setEffortPopOpen((v) => !v)
                  }}
                  title="切换推理档位"
                  className="yw-transition yw-ghost-muted inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[8px] px-2 text-[12px] font-normal"
                >
                  <span>推理 · {EFFORT_LABELS[thinkingLevel]}</span>
                  <IconChevronDown
                    size={11}
                    className="yw-transition shrink-0"
                    style={{ transform: effortPopOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
                  />
                </button>

                {effortPopOpen && (
                  <div
                    className="yw-popover-enter absolute bottom-full left-0 z-30 mb-2 min-w-[104px] overflow-hidden rounded-[11px] p-1"
                    style={{
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-strong)',
                      boxShadow: 'var(--shadow-popover)',
                    }}
                  >
                    {EFFORT_ORDER.map((lvl) => {
                      const active = thinkingLevel === lvl
                      return (
                        <button
                          key={lvl}
                          type="button"
                          data-active={active ? 'true' : 'false'}
                          onClick={() => {
                            setThinkingLevel(lvl)
                            setEffortPopOpen(false)
                          }}
                          className="yw-transition yw-sidebar-item flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px]"
                          style={{
                            color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                            fontWeight: active ? 500 : 400,
                          }}
                        >
                          <span>{EFFORT_LABELS[lvl]}</span>
                          {active && <IconCheck size={12} />}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>}
            </div>

            {/* 右下：单次成本预估 + 发送/停止圆钮 */}
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              {costEstimate && (draft.trim() || pendingAttachments.length > 0 || activeSkillChips.length > 0 || costPopOpen) && (
                <button
                  type="button"
                  data-testid="btn-cost-estimate"
                  data-active={costPopOpen ? 'true' : 'false'}
                  onClick={() => {
                    setModelPopOpen(false)
                    setEffortPopOpen(false)
                    setCostPopOpen((v) => !v)
                  }}
                  className="yw-transition yw-ghost-muted inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[8px] px-2 font-mono text-[11.5px] font-normal"
                >
                  <span>
                    {costEstimate.estimator === 'cheap-model-refined' ? '精估' :
                      costEstimate.priceSource === 'fallback-table' ? '参考' : '预估'}{' '}
                    {formatUsdEstimate(costEstimate.singleTurnUsd)}
                  </span>
                  {settings.showColdCacheEstimate && costEstimate.isColdCache && (
                    <span style={{ color: 'var(--status-warn-fg)' }}>· 冷缓存</span>
                  )}
                </button>
              )}

              {isRunning ? (
                <button
                  type="button"
                  data-testid="btn-abort"
                  onClick={() => void abortThread()}
                  className="yw-transition flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-full"
                  style={{
                    background: 'var(--status-err-fg)',
                    color: '#ffffff',
                    border: 'none',
                  }}
                  title="停止生成"
                  aria-label="停止生成"
                >
                  <IconStop size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="btn-send"
                  disabled={!canSend}
                  onClick={() => void sendPrompt()}
                  className="yw-transition flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full"
                  style={{
                    background: canSend ? 'var(--accent-solid)' : 'var(--btn-disabled-bg)',
                    color: canSend ? 'var(--accent-fg)' : 'var(--btn-disabled-fg)',
                    border: 'none',
                    cursor: canSend ? 'pointer' : 'default',
                  }}
                  title="发送"
                  aria-label="发送"
                >
                  <IconArrowUp size={15} strokeWidth={1.85} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      {empty && (
        <div
          data-testid="starters"
          className="yw-starters mt-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[12.5px]"
          style={{ visibility: draft || pendingAttachments.length || activeSkillChips.length ? 'hidden' : 'visible' }}
        >
          {[
            ['审查改动', '审查工作区最近的改动，指出可能的回归。'],
            ['排查报错', '帮我排查当前项目的构建报错。'],
            ['补写测试', '检查最近改动的模块，补齐边界测试。'],
          ].map(([label, text]) => (
            <button
              key={label}
              type="button"
              className="yw-transition yw-ghost-muted cursor-pointer rounded-[8px] px-3 py-1.5"
              onClick={() => {
                setDraft(text!)
                textareaRef.current?.focus()
              }}
            >{label}</button>
          ))}
        </div>
      )}
    </div>
  )
}
