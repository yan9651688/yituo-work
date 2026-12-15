/**
 * 设置弹窗：通用（外观/权限/记忆/精估/账号头像）、令牌池、桌宠画廊（110 只懒加载）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { GlobalMemoryMode, ModelDescriptor, ToolApprovalMode } from '@yituo-work/core'
import type { PetItem, PetSize, ThemePreference } from '../../shared/types'
import { useWorkbenchStore, type SettingsTab } from '../stores/workbench'
import { PetSprite } from './DeskPet'
import { IconBolt, IconCheck, IconClose, IconRefresh, IconSearch } from './Icons'
import { UserAvatar, resolveAccountLabel } from './Sidebar'

interface PetGalleryCardProps {
  pet: PetItem
  selected: boolean
  visible: boolean
  registerNode: (id: string, node: HTMLButtonElement | null) => void
  onSelect: (id: string) => void
}

function PetGalleryCard({ pet, selected, visible, registerNode, onSelect }: PetGalleryCardProps) {
  const [hovered, setHovered] = useState(false)
  const setRef = useCallback(
    (node: HTMLButtonElement | null) => registerNode(pet.id, node),
    [pet.id, registerNode],
  )

  return (
    <button
      ref={setRef}
      type="button"
      data-testid={`pet-card-${pet.id}`}
      data-pet-visible={visible ? 'true' : 'false'}
      aria-pressed={selected}
      title={pet.description || pet.displayName}
      onClick={() => onSelect(pet.id)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="yw-transition flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-[12px] p-2 text-left"
      style={{
        background: selected ? 'var(--bg-active)' : 'var(--bg-surface)',
        border: selected ? '1.5px solid var(--accent-solid)' : '1px solid var(--border-hairline)',
      }}
    >
      <div
        className="flex h-[78px] w-full items-center justify-center rounded-[8px]"
        style={{ background: 'var(--bg-canvas)' }}
      >
        {visible ? (
          <PetSprite pet={pet} row={hovered ? 3 : 0} width={52} active />
        ) : (
          <span
            aria-hidden="true"
            className="block rounded-[6px]"
            style={{ width: '52px', aspectRatio: '192 / 208' }}
          />
        )}
      </div>

      <div className="mt-1.5 flex min-w-0 items-center justify-between gap-1 px-0.5">
        <span
          className="truncate text-[12px] font-medium"
          style={{ color: 'var(--text-primary)' }}
        >
          {pet.displayName}
        </span>
        {selected ? (
          <span
            aria-label="已选中"
            className="inline-flex shrink-0 items-center"
            style={{ color: 'var(--text-primary)' }}
          >
            <IconCheck size={12.5} />
          </span>
        ) : pet.source === 'custom' ? (
          <span
            className="shrink-0 rounded-[4px] px-1 py-[1px] text-[10px]"
            style={{ background: 'var(--bg-subtle)', color: 'var(--text-muted)' }}
          >
            自导
          </span>
        ) : null}
      </div>
    </button>
  )
}

function PetsSettingsPanel() {
  const pets = useWorkbenchStore((s) => s.pets)
  const settings = useWorkbenchStore((s) => s.settings)
  const updateSettings = useWorkbenchStore((s) => s.updateSettings)
  const refreshPets = useWorkbenchStore((s) => s.refreshPets)
  const importPet = useWorkbenchStore((s) => s.importPet)

  const [query, setQuery] = useState('')
  const [importing, setImporting] = useState(false)
  const [importErr, setImportErr] = useState<string | null>(null)
  const [visibleIds, setVisibleIds] = useState<Set<string>>(() => new Set())

  const scrollRootRef = useRef<HTMLDivElement>(null)
  const observerRef = useRef<IntersectionObserver | null>(null)
  const nodeMapRef = useRef<Map<string, HTMLButtonElement>>(new Map())
  const fetchedOnceRef = useRef(false)

  useEffect(() => {
    if (pets.length === 0 && !fetchedOnceRef.current) {
      fetchedOnceRef.current = true
      void refreshPets().catch(() => {})
    }
  }, [pets.length, refreshPets])

  const filteredPets = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return pets
    return pets.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q),
    )
  }, [pets, query])

  // 单一共享 IntersectionObserver 懒加载 110 只精灵表，滚屏 60fps 零卡顿
  useEffect(() => {
    const root = scrollRootRef.current
    if (!root) return

    const observer = new IntersectionObserver(
      (entries) => {
        setVisibleIds((prev) => {
          let changed = false
          const next = new Set(prev)
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).dataset.petObserveId
            if (!id) continue
            if (entry.isIntersecting) {
              if (!next.has(id)) {
                next.add(id)
                changed = true
              }
            } else if (next.has(id)) {
              next.delete(id)
              changed = true
            }
          }
          return changed ? next : prev
        })
      },
      { root, rootMargin: '180px 0px' },
    )

    observerRef.current = observer
    for (const node of nodeMapRef.current.values()) {
      observer.observe(node)
    }

    return () => {
      observer.disconnect()
      observerRef.current = null
    }
  }, [])

  // 搜索条件变化时回到列表顶部，避免停留在空白滚动位置
  useEffect(() => {
    if (scrollRootRef.current) {
      scrollRootRef.current.scrollTop = 0
    }
  }, [query])

  const registerNode = useCallback((id: string, node: HTMLButtonElement | null) => {
    const prev = nodeMapRef.current.get(id)
    if (prev && prev !== node) {
      observerRef.current?.unobserve(prev)
      nodeMapRef.current.delete(id)
    }
    if (node) {
      node.dataset.petObserveId = id
      nodeMapRef.current.set(id, node)
      observerRef.current?.observe(node)
    }
  }, [])

  const handleImport = async (): Promise<void> => {
    setImportErr(null)
    setImporting(true)
    try {
      await importPet()
    } catch (err) {
      setImportErr(err instanceof Error ? err.message : '导入失败')
    } finally {
      setImporting(false)
    }
  }

  const handleSelectPet = useCallback(
    (id: string) => {
      void updateSettings({ petId: id })
    },
    [updateSettings],
  )

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {/* 顶部紧凑控制条：显示开关 + 尺寸分段 + 导入 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          role="switch"
          aria-checked={settings.petEnabled}
          data-testid="toggle-pet-enabled"
          onClick={() => void updateSettings({ petEnabled: !settings.petEnabled })}
          className="yw-transition inline-flex cursor-pointer items-center gap-2.5 rounded-[8px] px-1 py-0.5 text-[13px]"
          style={{ background: 'transparent', border: 'none', color: 'var(--text-primary)' }}
        >
          <span
            className="yw-transition relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-full"
            style={{
              background: settings.petEnabled ? 'var(--accent-solid)' : 'var(--border-strong)',
            }}
          >
            <span
              className="yw-transition block h-[16px] w-[16px] rounded-full"
              style={{
                background: settings.petEnabled ? 'var(--accent-fg)' : '#ffffff',
                transform: settings.petEnabled ? 'translateX(18px)' : 'translateX(2px)',
                boxShadow: '0 1px 2px rgba(0, 0, 0, 0.18)',
              }}
            />
          </span>
          <span>显示桌宠</span>
        </button>

        <div className="flex items-center gap-2">
          <div className="yw-segmented inline-flex gap-0.5">
            {(
              [
                ['sm', '小'],
                ['md', '中'],
                ['lg', '大'],
              ] as Array<[PetSize, string]>
            ).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                data-testid={`pet-size-${val}`}
                data-active={settings.petSize === val ? 'true' : 'false'}
                onClick={() => void updateSettings({ petSize: val })}
                className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-2.5 py-0.5 text-[12px]"
              >
                {lbl}
              </button>
            ))}
          </div>

          <button
            type="button"
            data-testid="btn-import-pet"
            disabled={importing}
            onClick={() => void handleImport()}
            className="yw-transition yw-btn-secondary cursor-pointer whitespace-nowrap rounded-[8px] px-3 py-1 text-[12px] font-medium disabled:opacity-45"
          >
            {importing ? '导入中…' : '导入'}
          </button>
        </div>
      </div>

      {/* 搜索框 */}
      <div className="flex shrink-0 items-center gap-2.5">
        <div
          className="flex min-w-0 flex-1 items-center gap-2 rounded-[9px] px-2.5 py-1.5"
          style={{
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <IconSearch size={13.5} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
          <input
            type="text"
            data-testid="input-pet-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索桌宠..."
            className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none"
            style={{ color: 'var(--text-primary)', border: 'none' }}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="yw-transition yw-ghost-muted inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px]"
              aria-label="清空搜索"
            >
              <IconClose size={11.5} />
            </button>
          )}
        </div>
        <span className="shrink-0 font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
          {filteredPets.length}
        </span>
      </div>

      {importErr && (
        <div
          className="shrink-0 rounded-[9px] px-3 py-1.5 text-[12px]"
          style={{ background: 'var(--status-err-bg)', color: 'var(--status-err-fg)' }}
        >
          {importErr}
        </div>
      )}

      {/* 3 列懒加载桌宠画廊 */}
      <div ref={scrollRootRef} className="min-h-0 flex-1 overflow-y-auto pr-0.5">
        {pets.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
            <span>暂无桌宠</span>
            <button
              type="button"
              onClick={() => void refreshPets()}
              className="yw-transition yw-btn-secondary cursor-pointer rounded-[8px] px-3 py-1 text-[12px]"
            >
              刷新
            </button>
          </div>
        ) : filteredPets.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
            <span>无匹配桌宠</span>
            <button
              type="button"
              onClick={() => setQuery('')}
              className="yw-transition yw-btn-secondary cursor-pointer rounded-[8px] px-3 py-1 text-[12px]"
            >
              清空搜索
            </button>
          </div>
        ) : (
          <div data-testid="pet-gallery-grid" className="grid grid-cols-3 gap-2.5 pb-1">
            {filteredPets.map((pet) => (
              <PetGalleryCard
                key={pet.id}
                pet={pet}
                selected={pet.id === settings.petId}
                visible={visibleIds.has(pet.id)}
                registerNode={registerNode}
                onSelect={handleSelectPet}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function PluginsSettingsPanel() {
  const skills = useWorkbenchStore((s) => s.skills)
  const toggleSkillEnabled = useWorkbenchStore((s) => s.toggleSkillEnabled)
  const [query, setQuery] = useState('')

  const manageable = useMemo(
    () => skills.filter((item) => item.kind !== 'action'),
    [skills],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return manageable
    return manageable.filter(
      (item) =>
        item.command.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.oneLiner.toLowerCase().includes(q) ||
        item.pluginName.toLowerCase().includes(q) ||
        item.triggers.some((t) => t.toLowerCase().includes(q)),
    )
  }, [manageable, query])

  const sections = useMemo(() => {
    const pstackItems = filtered.filter((i) => i.source === 'pstack')
    const builtinSkills = filtered.filter((i) => i.source === 'builtin-skill')
    const localSkills = filtered.filter((i) => i.source === 'workspace' || i.source === 'user')
    return [
      { key: 'pstack', title: 'Pstack', badge: 'MIT', items: pstackItems },
      { key: 'builtin-skill', title: '热门 Skill', badge: '关键词触发', items: builtinSkills },
      { key: 'local', title: '本地扩展', badge: '.yituo/skills', items: localSkills },
    ].filter((s) => s.items.length > 0)
  }, [filtered])

  return (
    <div data-testid="plugins-settings-panel" className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2.5">
        <div
          className="flex min-w-0 flex-1 items-center gap-2 rounded-[9px] px-2.5 py-1.5"
          style={{
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <IconSearch size={13.5} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
          <input
            type="text"
            data-testid="input-plugin-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索命令、技能或触发词..."
            className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none"
            style={{ color: 'var(--text-primary)', border: 'none' }}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="yw-transition yw-ghost-muted inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px]"
              aria-label="清空搜索"
            >
              <IconClose size={11.5} />
            </button>
          )}
        </div>
        <span className="shrink-0 font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
          {filtered.length}
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
        {sections.length === 0 ? (
          <div className="py-12 text-center text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
            无匹配插件或技能
          </div>
        ) : (
          <div className="flex flex-col gap-4 pb-1">
            {sections.map((section) => (
              <div key={section.key} className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2 px-1">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {section.title}
                  </span>
                  <span
                    className="rounded-[5px] px-1.5 py-[1px] font-mono text-[10.5px]"
                    style={{ background: 'var(--bg-subtle)', color: 'var(--text-muted)' }}
                  >
                    {section.badge}
                  </span>
                </div>

                <div className="flex flex-col gap-1.5">
                  {section.items.map((item) => {
                    const isSkill = item.kind === 'skill'
                    return (
                      <div
                        key={item.id}
                        data-testid={`plugin-row-${item.command}`}
                        className="flex items-center justify-between gap-3 rounded-[11px] px-3 py-2.5"
                        style={{
                          background: 'var(--bg-canvas)',
                          border: '1px solid var(--border-hairline)',
                          opacity: item.enabled ? 1 : 0.58,
                        }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {isSkill && (
                              <IconBolt size={12} className="shrink-0" style={{ color: 'var(--skill-accent-fg)' }} />
                            )}
                            <span className="font-mono text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                              /{item.command}
                            </span>
                            <span className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                              {item.name}
                            </span>
                          </div>
                          <div className="mt-0.5 truncate text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                            {item.oneLiner}
                          </div>
                          {item.triggers.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {item.triggers.slice(0, 4).map((kw) => (
                                <span
                                  key={kw}
                                  className="rounded-[5px] px-1.5 py-[1px] text-[10.5px]"
                                  style={{ background: 'var(--skill-accent-bg)', color: 'var(--skill-accent-fg)' }}
                                >
                                  {kw}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        <button
                          type="button"
                          role="switch"
                          aria-checked={item.enabled}
                          data-testid={`toggle-skill-${item.command}`}
                          onClick={() => void toggleSkillEnabled(item.id)}
                          className="yw-transition relative inline-flex h-[20px] w-[36px] shrink-0 cursor-pointer items-center rounded-full"
                          style={{
                            border: 'none',
                            background: item.enabled ? 'var(--accent-solid)' : 'var(--border-strong)',
                          }}
                        >
                          <span
                            className="yw-transition block h-[16px] w-[16px] rounded-full"
                            style={{
                              background: item.enabled ? 'var(--accent-fg)' : '#ffffff',
                              transform: item.enabled ? 'translateX(18px)' : 'translateX(2px)',
                              boxShadow: '0 1px 2px rgba(0, 0, 0, 0.18)',
                            }}
                          />
                        </button>
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function ConnectionSelect(props: {
  role: 'brain' | 'helper'
  models: readonly ModelDescriptor[]
  modelId: string
  tokenId: string
  auto: string
  onSelect: (modelId: string, tokenId: string) => Promise<void>
}) {
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const keyOf = (model: ModelDescriptor) => model.tokenId + '::' + model.id
  const selected = props.modelId ? props.tokenId + '::' + props.modelId : ''
  const missing = selected && !props.models.some(model => keyOf(model) === selected)
  const change = async (value: string) => {
    const chosen = props.models.find(model => keyOf(model) === value)
    if (saving || (value && !chosen)) return
    setSaving(true)
    setFailed(false)
    try {
      await props.onSelect(chosen?.id ?? '', chosen?.tokenId ?? '')
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <select
        aria-label={props.role === 'brain' ? '主模型' : '辅助模型'}
        data-testid={`select-${props.role}-model`}
        disabled={saving}
        value={selected}
        onChange={e => void change(e.target.value)}
        className="yw-transition yw-input w-full max-w-[248px] rounded-[8px] px-2.5 py-1.5 font-mono text-[12px] outline-none"
      >
        <option value="">{props.auto}</option>
        {missing && <option disabled value={selected}>连接不可用 · 请重选</option>}
        {props.models.map(model => (
          <option key={keyOf(model)} value={keyOf(model)}>{model.id} · {model.tokenLabel}</option>
        ))}
      </select>
      {failed && <span role="alert" className="text-[12px] text-[var(--status-err-fg)]">设置未保存，请重试</span>}
    </div>
  )
}

export function SettingsModal() {
  const open = useWorkbenchStore((s) => s.settingsOpen)
  const savingConnection = useWorkbenchStore(s => s.connectionActivity === 'saving')
  const initialFocus = useWorkbenchStore((s) => s.settingsInitialFocus)
  const auth = useWorkbenchStore((s) => s.auth)
  const tokens = useWorkbenchStore((s) => s.tokens)
  const models = useWorkbenchStore((s) => s.models)
  const poolTopology = useWorkbenchStore((s) => s.poolTopology)
  const helperModel = useWorkbenchStore((s) => s.helperModel)
  const settings = useWorkbenchStore((s) => s.settings)

  const closeSettings = useWorkbenchStore((s) => s.closeSettings)
  const logout = useWorkbenchStore((s) => s.logout)
  const addManualToken = useWorkbenchStore((s) => s.addManualToken)
  const removeManualToken = useWorkbenchStore((s) => s.removeManualToken)
  const refreshModels = useWorkbenchStore((s) => s.refreshModels)
  const setPreferredBrain = useWorkbenchStore((s) => s.setPreferredBrain)
  const updateSettings = useWorkbenchStore((s) => s.updateSettings)
  const pickAvatar = useWorkbenchStore((s) => s.pickAvatar)
  const clearAvatar = useWorkbenchStore((s) => s.clearAvatar)

  const memoryError = useWorkbenchStore(s => s.memoryError)
  const [savingMode, setSavingMode] = useState(false)
  const [modeError, setModeError] = useState(false)
  const changeMode = async (input: { approvalMode: ToolApprovalMode } | { globalMemoryMode: GlobalMemoryMode }) => {
    if (savingMode) return
    setModeError(false)
    setSavingMode(true)
    try {
      await updateSettings(input)
    } catch {
      setModeError(true)
    } finally {
      setSavingMode(false)
    }
  }
  const [tab, setTab] = useState<SettingsTab>(initialFocus)
  const [label, setLabel] = useState('')
  const [group, setGroup] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [pending, setPending] = useState<string | null>(null)
  const [tokenErr, setTokenErr] = useState<string | null>(null)
  const [logoutError, setLogoutError] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarErr, setAvatarErr] = useState<string | null>(null)
  const [displayNameDraft, setDisplayNameDraft] = useState(settings.userDisplayName ?? '')

  useEffect(() => {
    if (open) {
      setTab(initialFocus)
      setModeError(false)
      setTokenErr(null)
      setLogoutError(false)
      setAvatarErr(null)
      setDisplayNameDraft(settings.userDisplayName ?? '')
    }
  }, [open, initialFocus, settings.userDisplayName])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeSettings()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, closeSettings])

  if (!open) return null

  const submitToken = async (): Promise<void> => {
    setTokenErr(null)
    setPending('add')
    try {
      await addManualToken({
        label: label.trim() || group.trim() || '扩展令牌',
        group: group.trim() || 'default',
        baseUrl: baseUrl.trim() || undefined,
        apiKey,
      })
      setLabel('')
      setGroup('')
      setBaseUrl('')
      setApiKey('')
    } catch (err) {
      setTokenErr(err instanceof Error ? err.message : '添加失败')
    } finally {
      setPending(null)
    }
  }

  const handlePickAvatar = async (): Promise<void> => {
    setAvatarErr(null)
    setAvatarBusy(true)
    try {
      await pickAvatar()
    } catch (err) {
      setAvatarErr(err instanceof Error ? err.message : '更换头像失败')
    } finally {
      setAvatarBusy(false)
    }
  }

  const handleClearAvatar = async (): Promise<void> => {
    setAvatarErr(null)
    setAvatarBusy(true)
    try {
      await clearAvatar()
    } catch (err) {
      setAvatarErr(err instanceof Error ? err.message : '恢复失败')
    } finally {
      setAvatarBusy(false)
    }
  }

  const commitDisplayName = async (): Promise<void> => {
    const trimmed = displayNameDraft.trim()
    setDisplayNameDraft(trimmed)
    if (trimmed === (settings.userDisplayName ?? '')) return
    await updateSettings({ userDisplayName: trimmed })
  }

  const account =
    auth.phase === 'authenticated'
      ? resolveAccountLabel(auth.user, settings.userDisplayName)
      : null

  return (
    <div
      data-testid="settings-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{
        background: 'rgba(0, 0, 0, 0.28)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
      }}
      onClick={closeSettings}
    >
      <div
        className="yw-popover-enter flex max-h-[82vh] w-[564px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[18px]"
        style={{
          height: tab === 'pets' || tab === 'plugins' ? 'min(620px, 82vh)' : undefined,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-modal)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex shrink-0 items-center justify-between px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <div className="flex items-center gap-4">
            <h2
              className="m-0 text-[14px] font-medium tracking-[-0.01em]"
              style={{ color: 'var(--text-primary)' }}
            >
              设置
            </h2>
            <div className="yw-segmented inline-flex gap-0.5">
              <button
                type="button"
                data-testid="settings-tab-general"
                data-active={tab === 'general' ? 'true' : 'false'}
                onClick={() => setTab('general')}
                className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-3 py-0.5 text-[12px]"
              >
                通用
              </button>
              <button
                type="button"
                data-testid="settings-tab-tokens"
                data-active={tab === 'tokens' ? 'true' : 'false'}
                onClick={() => setTab('tokens')}
                className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-3 py-0.5 text-[12px]"
              >
                令牌池
              </button>
              <button
                type="button"
                data-testid="settings-tab-plugins"
                data-active={tab === 'plugins' ? 'true' : 'false'}
                onClick={() => setTab('plugins')}
                className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-3 py-0.5 text-[12px]"
              >
                插件
              </button>
              <button
                type="button"
                data-testid="settings-tab-pets"
                data-active={tab === 'pets' ? 'true' : 'false'}
                onClick={() => setTab('pets')}
                className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-3 py-0.5 text-[12px]"
              >
                桌宠
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={closeSettings}
            aria-label="关闭"
            title="关闭"
            className="yw-transition yw-ghost-muted inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[7px]"
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className={tab === 'pets' ? 'flex min-h-0 flex-1 flex-col overflow-hidden p-5' : 'flex-1 overflow-y-auto p-5'}>
          {tab === 'general' ? (
            <div className="flex flex-col gap-4 text-[13px]">
              {/* 主题 */}
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--text-primary)' }}>外观</span>
                <div className="yw-segmented inline-flex gap-0.5">
                  {(
                    [
                      ['system', '跟随系统'],
                      ['light', '浅色'],
                      ['dark', '深色'],
                    ] as Array<[ThemePreference, string]>
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      data-testid={`theme-opt-${val}`}
                      data-active={settings.theme === val ? 'true' : 'false'}
                      onClick={() => void updateSettings({ theme: val })}
                      className="yw-transition yw-segmented-btn cursor-pointer rounded-[6px] px-2.5 py-1 text-[12px]"
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              {/* 审批档位 */}
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--text-primary)' }}>工具权限</span>
                <select
                  data-testid="select-approval-mode"
                  disabled={savingMode}
                  value={settings.approvalMode}
                  onChange={(e) => void changeMode({ approvalMode: e.target.value as ToolApprovalMode })}
                  className="yw-transition yw-input rounded-[8px] px-2.5 py-1.5 text-[12.5px] outline-none"
                >
                  <option value="auto-all">全自动</option>
                  <option value="auto-workspace-write">工作区内自动</option>
                  <option value="ask-write-and-bash">写入与命令确认</option>
                </select>
              </div>

              {/* 全局记忆沉淀 */}
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--text-primary)' }}>跨会话记忆</span>
                <select
                  data-testid="select-memory-mode"
                  disabled={savingMode || !!memoryError}
                  value={settings.globalMemoryMode}
                  onChange={(e) => void changeMode({ globalMemoryMode: e.target.value as GlobalMemoryMode })}
                  className="yw-transition yw-input rounded-[8px] px-2.5 py-1.5 text-[12.5px] outline-none"
                >
                  <option value="confirm">先确认</option>
                  <option value="auto">自动记住</option>
                  <option value="off">暂停使用</option>
                </select>
              </div>

              {(modeError || memoryError) && (
                <span role="alert" className="text-[12px] text-[var(--status-err-fg)]">
                  {modeError ? '设置未保存，请重试' : memoryError}
                </span>
              )}

              {/* 便宜辅助模型（单次成本精估与压缩） */}
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--text-primary)' }}>辅助模型</span>
                <ConnectionSelect
                  role="helper"
                  models={models}
                  modelId={settings.helperModelId}
                  tokenId={settings.helperTokenId || (helperModel?.id === settings.helperModelId ? helperModel.tokenId : '')}
                  auto="自动选择"
                  onSelect={(helperModelId, helperTokenId) => updateSettings({ helperModelId, helperTokenId })}
                />
              </div>

              {/* 账号与头像卡片 */}
              {auth.phase === 'authenticated' && account && (
                <div
                  className="mt-1 flex flex-col gap-3 rounded-[14px] p-4"
                  style={{
                    background: 'var(--bg-canvas)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <UserAvatar
                        size={40}
                        userId={auth.user.id}
                        username={auth.user.username}
                        displayName={account.primaryName}
                        avatarDataUrl={settings.userAvatarDataUrl}
                      />
                      <div className="min-w-0">
                        <div
                          data-testid="settings-account-name"
                          className="truncate text-[13.5px] font-medium"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {account.primaryName}
                        </div>
                        <div
                          data-testid="settings-account-sub"
                          className="truncate text-[12px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {account.showUsernameInSub
                            ? `@${account.username} · ${auth.group}`
                            : auth.group}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      data-testid="btn-logout"
                      disabled={!!pending}
                      onClick={() => {
                        setPending('logout')
                        setLogoutError(false)
                        void logout().catch(() => setLogoutError(true)).finally(() => setPending(null))
                      }}
                      className="yw-transition shrink-0 cursor-pointer whitespace-nowrap rounded-[8px] px-3 py-1.5 text-[12px] font-medium hover:opacity-90"
                      style={{
                        background: 'var(--status-err-bg)',
                        color: 'var(--status-err-fg)',
                        border: 'none',
                      }}
                    >
                      {pending === 'logout' ? '退出中…' : '退出登录'}
                    </button>
                  </div>

                  {savingConnection && <div role="status" className="text-xs">如有系统授权提示，请先处理</div>}
                  {logoutError && (
                    <div role="alert" className="text-[12px]" style={{ color: 'var(--status-err-fg)' }}>
                      退出失败，连接已保留
                    </div>
                  )}

                  <div
                    className="flex items-center justify-between gap-3 pt-3"
                    style={{ borderTop: '1px solid var(--border-hairline)' }}
                  >
                    <label
                      htmlFor="yw-user-display-name"
                      className="shrink-0 text-[12.5px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      显示名称
                    </label>
                    <input
                      id="yw-user-display-name"
                      type="text"
                      data-testid="input-user-display-name"
                      value={displayNameDraft}
                      onChange={(e) => setDisplayNameDraft(e.target.value)}
                      onBlur={() => void commitDisplayName()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          void commitDisplayName()
                          e.currentTarget.blur()
                        }
                      }}
                      placeholder={account.autoName}
                      maxLength={32}
                      className="yw-transition yw-input min-w-0 max-w-[248px] flex-1 rounded-[8px] px-2.5 py-1.5 text-[12.5px] outline-none"
                    />
                  </div>

                  <div
                    className="flex flex-wrap items-center gap-2 pt-3"
                    style={{ borderTop: '1px solid var(--border-hairline)' }}
                  >
                    <button
                      type="button"
                      data-testid="btn-pick-avatar"
                      disabled={avatarBusy}
                      onClick={() => void handlePickAvatar()}
                      className="yw-transition yw-btn-secondary cursor-pointer whitespace-nowrap rounded-[8px] px-3 py-1 text-[12px] font-medium disabled:opacity-45"
                    >
                      更换头像
                    </button>

                    {settings.userAvatarDataUrl && (
                      <button
                        type="button"
                        data-testid="btn-clear-avatar"
                        disabled={avatarBusy}
                        onClick={() => void handleClearAvatar()}
                        className="yw-transition yw-ghost cursor-pointer whitespace-nowrap rounded-[8px] px-2.5 py-1 text-[12px] disabled:opacity-45"
                      >
                        恢复默认
                      </button>
                    )}

                    {avatarErr && (
                      <span className="text-[11.5px]" style={{ color: 'var(--status-err-fg)' }}>
                        {avatarErr}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : tab === 'tokens' ? (
            <div className="flex flex-col gap-4">
              {/* v1.1 模型调度选择器 */}
              {models.length > 0 && (
                <div
                  data-testid="brain-router-card"
                  className="flex flex-col gap-2.5 rounded-[14px] p-4"
                  style={{ background: 'var(--bg-canvas)', border: '1px solid var(--border-hairline)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                      <IconBolt size={13} style={{ color: 'var(--skill-accent-fg)' }} />
                      <span>模型调度</span>
                    </span>
                    <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {poolTopology.isHeterogeneous ? '异构协同就绪' : '直接处理'}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      主模型
                    </span>
                    <ConnectionSelect
                      role="brain"
                      models={models}
                      modelId={settings.preferredBrainModelId}
                      tokenId={settings.preferredBrainTokenId || (poolTopology.brain?.id === settings.preferredBrainModelId ? poolTopology.brain.tokenId : '')}
                      auto={poolTopology.brain ? '自动推选（' + poolTopology.brain.id + '）' : '自动推选'}
                      onSelect={setPreferredBrain}
                    />
                  </div>

                  {poolTopology.isHeterogeneous && (
                    <div className="flex min-w-0 flex-col gap-2 text-[12px] text-[var(--text-secondary)]">
                      {([
                        ['执行模型', poolTopology.worker],
                        ['轻量模型', poolTopology.dispatcher],
                      ] as const).map(([label, model]) => (
                        <div key={label} className="flex justify-between gap-2">
                          <span className="shrink-0">{label}</span>
                          <span className="truncate font-mono" title={model?.tokenLabel}>
                            {model?.id}
                            {model && models.some(m => m.id === model.id && m.tokenId !== model.tokenId) && ' · ' + model.tokenLabel}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* 已有令牌列表 */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between text-[12px]">
                  <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                    已接入令牌（{tokens.length}）
                  </span>
                  <button
                    type="button"
                    disabled={!!pending}
                    onClick={() => {
                      setPending('refresh')
                      setTokenErr(null)
                      void refreshModels()
                        .catch(() => setTokenErr('刷新失败，请重试'))
                        .finally(() => setPending(null))
                    }}
                    className="yw-transition yw-ghost-muted inline-flex cursor-pointer items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px]"
                  >
                    <IconRefresh size={12.5} />
                    <span>{pending === 'refresh' ? '刷新中…' : '刷新模型'}</span>
                  </button>
                </div>

                {savingConnection && <div role="status" className="text-xs">如有系统授权提示，请先处理</div>}
                {tokens.map((t) => (
                  <div
                    key={t.id}
                    data-testid={`token-row-${t.id}`}
                    className="flex items-center justify-between gap-2 rounded-[12px] px-3.5 py-3"
                    style={{ background: 'var(--bg-canvas)', border: '1px solid var(--border-hairline)' }}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                        <span>{t.label}</span>
                        <span
                          className="rounded-[5px] px-1.5 py-[1px] text-[11px] font-normal"
                          style={{ background: 'var(--bg-hover)', color: 'var(--text-secondary)' }}
                        >
                          {t.group}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {t.maskedKey} · {t.status === 'error'
                          ? <span style={{ color: 'var(--status-warn-fg)' }}>{t.errorMessage}</span>
                          : t.modelCount + ' 个模型'}
                      </div>
                    </div>
                    {t.source === 'manual' && (
                      <button
                        type="button"
                        disabled={!!pending}
                        onClick={() => {
                          setPending(t.id)
                          setTokenErr(null)
                          void removeManualToken(t.id)
                            .catch(() => setTokenErr('移除失败，请重试'))
                            .finally(() => setPending(null))
                        }}
                        className="yw-transition yw-ghost shrink-0 cursor-pointer whitespace-nowrap rounded-[7px] px-2.5 py-1 text-[12px]"
                        style={{ color: 'var(--status-err-fg)' }}
                      >
                        {pending === t.id ? '移除中…' : '移除'}
                      </button>
                    )}
                  </div>
                ))}
              </div>

              {/* 补齐额外易拓令牌表单 */}
              <div
                className="flex flex-col gap-2.5 rounded-[14px] p-4"
                style={{ background: 'var(--bg-canvas)', border: '1px solid var(--border-hairline)' }}
              >
                <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  补齐扩展令牌
                </div>
                {tokenErr && (
                  <div
                    className="rounded-[8px] px-3 py-1.5 text-[12px]"
                    style={{ background: 'var(--status-err-bg)', color: 'var(--status-err-fg)' }}
                  >
                    {tokenErr}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    data-testid="input-token-label"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="名称（如 DeepSeek 专组）"
                    className="yw-transition yw-input rounded-[8px] px-3 py-1.5 text-[12.5px] outline-none"
                  />
                  <input
                    type="text"
                    data-testid="input-token-group"
                    value={group}
                    onChange={(e) => setGroup(e.target.value)}
                    placeholder="分组名（如 deepseek-cn）"
                    className="yw-transition yw-input rounded-[8px] px-3 py-1.5 text-[12.5px] outline-none"
                  />
                </div>
                <input
                  type="text"
                  data-testid="input-token-baseurl"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="网关地址（可选，默认易拓网关，支持 OpenAI / Anthropic / DeepSeek）"
                  className="yw-transition yw-input rounded-[8px] px-3 py-1.5 font-mono text-[12px] outline-none"
                />
                <input
                  type="password"
                  data-testid="input-token-key"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="sk-..."
                  className="yw-transition yw-input rounded-[8px] px-3 py-1.5 font-mono text-[12.5px] outline-none"
                />
                <div className="flex justify-end pt-0.5">
                  <button
                    type="button"
                    data-testid="btn-submit-token"
                    disabled={!!pending || !apiKey.trim()}
                    onClick={() => void submitToken()}
                    className="yw-transition yw-btn-primary cursor-pointer rounded-[9px] px-4 py-1.5 text-[12.5px] font-medium disabled:opacity-40"
                  >
                    {pending === 'add' ? '验证中…' : '添加令牌'}
                  </button>
                </div>
              </div>
            </div>
          ) : tab === 'plugins' ? (
            <PluginsSettingsPanel />
          ) : (
            <PetsSettingsPanel />
          )}
        </div>
      </div>
    </div>
  )
}
