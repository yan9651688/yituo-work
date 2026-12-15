/**
 * 左栏（对齐 Codex / Antigravity macOS 原生侧栏结构）：
 * - 顶部 44px 交通灯留白拖拽行 + 右侧收起侧栏图标
 * - 品牌标识 + 一级无框悬停主操作行（「新建会话」「添加工作区」）
 * - 工作区与会话树 + 底部柔和头像与设置入口
 */

import { useEffect, useState } from 'react'
import type { Vendor } from '@yituo-work/core'
import type { ThreadSummary } from '../../shared/types'
import { useWorkbenchStore } from '../stores/workbench'
import { BrandMark } from './BrandMark'
import {
  IconArchive,
  IconChevronRight,
  IconClose,
  IconSearch,
  IconFolderPlus,
  IconPlus,
  IconSettings,
  IconSidebarLeft,
  IconSquarePen,
} from './Icons'

/** 低饱和度莫兰迪 / Apple 渐近色系，克制柔和不刺眼 */
const AVATAR_GRADIENTS: ReadonlyArray<readonly [string, string]> = [
  ['#5B7BA6', '#456188'],
  ['#538482', '#3D6867'],
  ['#786F9E', '#5D5580'],
  ['#A67B67', '#896150'],
  ['#5B8471', '#456858'],
  ['#9A6D7C', '#7D5564'],
  ['#5D778D', '#475F74'],
  ['#666D78', '#4C535D'],
]

function pickAvatarGradient(seed: string): readonly [string, string] {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  const idx = (hash >>> 0) % AVATAR_GRADIENTS.length
  return AVATAR_GRADIENTS[idx] ?? (['#5B7BA6', '#456188'] as const)
}

const PLACEHOLDER_DISPLAY_NAME_RE = /^(root\s*user|root|admin|administrator|user)$/i

export interface AccountUserLike {
  username?: string | null
  display_name?: string | null
}

export interface ResolvedAccountLabel {
  primaryName: string
  autoName: string
  username: string
  showUsernameInSub: boolean
}

export function resolveAccountLabel(
  user?: AccountUserLike | null,
  customName?: string | null,
): ResolvedAccountLabel {
  if (!user) {
    return {
      primaryName: '未登录',
      autoName: '未登录',
      username: '',
      showUsernameInSub: false,
    }
  }
  const username = user.username?.trim() ?? ''
  const rawDisplay = user.display_name?.trim() ?? ''
  const isPlaceholder = !rawDisplay || PLACEHOLDER_DISPLAY_NAME_RE.test(rawDisplay)
  const autoName = !isPlaceholder ? rawDisplay : username || '未登录'
  const trimmedCustom = customName?.trim() ?? ''
  const primaryName = trimmedCustom || autoName
  const showUsernameInSub = Boolean(
    username && primaryName.toLowerCase() !== username.toLowerCase(),
  )
  return { primaryName, autoName, username, showUsernameInSub }
}

function pickInitial(displayName?: string, username?: string): string {
  const source = (displayName || username || 'U').trim()
  const first = Array.from(source)[0]
  return first ? first.toUpperCase() : 'U'
}

export interface UserAvatarProps {
  userId?: number | string
  username?: string
  displayName?: string
  avatarDataUrl?: string
  size?: number
  testId?: string
  title?: string
}

export function UserAvatar({
  userId,
  username,
  displayName,
  avatarDataUrl,
  size = 30,
  testId,
  title,
}: UserAvatarProps) {
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    setImgFailed(false)
  }, [avatarDataUrl])

  const hasImage = Boolean(avatarDataUrl && !imgFailed)
  const [fromColor, toColor] = pickAvatarGradient(`${userId ?? ''}:${username ?? ''}`)
  const initial = pickInitial(displayName, username)
  const label = displayName || username || '用户头像'

  return (
    <span
      data-testid={testId}
      title={title}
      className="relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full select-none"
      style={{
        width: `${size}px`,
        height: `${size}px`,
        background: hasImage ? 'var(--bg-subtle)' : `linear-gradient(135deg, ${fromColor}, ${toColor})`,
        color: '#ffffff',
        fontSize: `${Math.round(size * 0.42)}px`,
        fontWeight: 500,
        lineHeight: 1,
        boxShadow: hasImage ? undefined : 'inset 0 0 0 1px rgba(255, 255, 255, 0.16)',
      }}
    >
      {hasImage ? (
        <>
          <img
            src={avatarDataUrl}
            alt={label}
            draggable={false}
            onError={() => setImgFailed(true)}
            className="h-full w-full rounded-full object-cover"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-full"
            style={{ boxShadow: 'inset 0 0 0 1px var(--border-strong)' }}
          />
        </>
      ) : (
        <span>{initial}</span>
      )}
    </span>
  )
}

function vendorDotColor(vendor?: Vendor): string {
  if (vendor === 'codex') return 'var(--vendor-codex)'
  if (vendor === 'claude') return 'var(--vendor-claude)'
  if (vendor === 'deepseek') return 'var(--vendor-deepseek)'
  return 'var(--border-strong)'
}

export function Sidebar() {
  const projects = useWorkbenchStore((s) => s.projects)
  const threads = useWorkbenchStore((s) => s.threads)
  const awaiting = useWorkbenchStore(s => s.awaitingApproval)
  const running = useWorkbenchStore(s => s.runningThreads)
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId)
  const currentProject = threads.find(t => t.id === activeThreadId)?.projectId ?? projects[0]?.id
  const auth = useWorkbenchStore((s) => s.auth)
  const tokens = useWorkbenchStore((s) => s.tokens)
  const settings = useWorkbenchStore((s) => s.settings)
  const addProject = useWorkbenchStore((s) => s.addProject)
  const createThread = useWorkbenchStore((s) => s.createThread)
  const selectThread = useWorkbenchStore((s) => s.selectThread)
  const archived = useWorkbenchStore(s => s.archivedThreads)
  const manageThread = useWorkbenchStore(s => s.manageThread)
  const compacting = useWorkbenchStore(s => s.compactionState.active ? s.compactionState.threadId : null)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const keyword = query.trim().toLowerCase()
  const matches = (t: ThreadSummary) => !keyword || [
    t.title, t.lastModelId, t.selection?.modelId, projects.find(p => p.id === t.projectId)?.name,
  ].some(value => value?.toLowerCase().includes(keyword))
  const visible = threads.filter(matches)
  const archivedResults = archived.filter(matches)
  const showArchived = expanded || !!keyword
  const openSettings = useWorkbenchStore((s) => s.openSettings)
  const toggleSidebarOpen = useWorkbenchStore((s) => s.toggleSidebarOpen)

  const user = auth.phase === 'authenticated' ? auth.user : null
  const account = resolveAccountLabel(user, settings.userDisplayName)
  const subLabel = account.showUsernameInSub
    ? `@${account.username} · ${tokens.length} 把令牌`
    : `${tokens.length} 把令牌`

  return (
    <aside
      data-testid="sidebar"
      className="flex h-full shrink-0 flex-col select-none"
      style={{
        width: 'var(--sidebar-w)',
        background: 'var(--bg-sidebar)',
        borderRight: '1px solid var(--border-hairline)',
      }}
    >
      {/* 顶部 44px macOS 交通灯拖拽区：左侧 78px 安全留白，右侧仅放极轻收起侧栏图标 */}
      <div
        className="drag-region flex shrink-0 items-center justify-end pr-2.5"
        style={{
          height: 'var(--header-h)',
          paddingLeft: '78px',
        }}
      >
        <button
          type="button"
          data-testid="btn-collapse-sidebar"
          onClick={toggleSidebarOpen}
          title="收起侧栏"
          aria-label="收起侧栏"
          className="no-drag yw-transition yw-ghost-muted inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px]"
        >
          <IconSidebarLeft size={15} />
        </button>
      </div>

      {/* 轻盈品牌标识行 */}
      <div className="flex shrink-0 items-center gap-2 px-3 pt-1 pb-2.5">
        <BrandMark size={20} />
        <span
          className="truncate text-[13.5px] font-medium tracking-[-0.015em]"
          style={{ color: 'var(--text-primary)' }}
        >
          易拓·Work
        </span>
      </div>

      {/* 一级无框主操作行 */}
      <div className="flex shrink-0 flex-col gap-0.5 px-2 pb-2">
        <button
          type="button"
          data-testid="btn-new-thread"
          title="新建会话"
          onClick={() => currentProject && void createThread(currentProject)}
          className="yw-transition yw-sidebar-item flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px] font-normal whitespace-nowrap"
          style={{ color: 'var(--text-primary)' }}
        >
          <IconSquarePen size={15} className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
          <span className="truncate">新建会话</span>
        </button>

        <button
          type="button"
          data-testid="btn-add-project"
          title="添加工作区"
          onClick={() => void addProject()}
          className="yw-transition yw-sidebar-item flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px] font-normal whitespace-nowrap"
          style={{ color: 'var(--text-primary)' }}
        >
          <IconFolderPlus size={15} className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
          <span className="truncate">添加工作区</span>
        </button>
      </div>

      {/* 工作区与会话树 */}
      <div className="flex-1 overflow-y-auto px-2 pt-2 pb-2">
        {(threads.length + archived.length >= 6 || !!query) && (
          <label className="mb-2 flex h-7 items-center gap-2 rounded-[7px] bg-[var(--bg-subtle)] px-2.5 text-[var(--text-muted)]">
            <IconSearch size={13} />
            <input type="search" aria-label="搜索会话" data-testid="thread-search" value={query}
              onChange={event => setQuery(event.target.value)} placeholder="搜索会话"
              className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--text-primary)]" />
          </label>
        )}
        {keyword && !visible.length && !archivedResults.length && (
          <div className="py-4 text-center text-[12px] text-[var(--text-muted)]">未找到会话</div>
        )}
        {projects.map((proj) => {
          const projThreads = visible.filter(t => t.projectId === proj.id)
          if (keyword && !projThreads.length) return null
          return (
            <div key={proj.id} className="mb-3.5">
              <div className="group/proj mb-1 flex h-7 items-center justify-between gap-1 px-2.5">
                <span
                  className="truncate text-[11.5px] font-medium tracking-[0.005em]"
                  style={{ color: 'var(--text-muted)' }}
                  title={proj.path}
                >
                  {proj.name}
                </span>
                <button
                  type="button"
                  onClick={() => void createThread(proj.id)}
                  className="yw-transition yw-ghost-muted inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] opacity-0 group-hover/proj:opacity-100 focus-visible:opacity-100"
                  title="在此工作区新建会话"
                  aria-label="在此工作区新建会话"
                >
                  <IconPlus size={13} />
                </button>
              </div>

              <div className="flex flex-col gap-0.5">
                {projThreads.map((th) => {
                  const active = th.id === activeThreadId
                  return (
                    <div
                      key={th.id}
                      data-testid={`thread-item-${th.id}`}
                      data-active={active ? 'true' : 'false'}
                      className="group yw-transition yw-sidebar-item flex h-8 cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5"
                    >
                      <button type="button" title={th.title} aria-current={active ? 'page' : undefined}
                        onClick={() => { setQuery(''); void selectThread(th.id) }}
                        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 bg-transparent text-left">
                        <span
                          className="h-[6px] w-[6px] shrink-0 rounded-full"
                          style={{ background: vendorDotColor(th.lastVendor) }}
                        />
                        <span
                          className="truncate text-[13px]"
                          style={{
                            color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                            fontWeight: active ? 500 : 400,
                          }}
                        >
                          {th.title}
                        </span>
                      </button>
                      {awaiting.includes(th.id) ? (
                        <span className="shrink-0 text-[11px] text-[var(--status-warn-fg)]">待确认</span>
                      ) : running.includes(th.id) || compacting === th.id ? (
                        <span className="yw-streaming-dot h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-solid)]" aria-label="正在执行" />
                      ) : (threads.length > 1 || th.messageCount > 0) && (
                        <button
                          type="button"
                          data-testid={'archive-thread-' + th.id}
                          onClick={() => void manageThread(th.id, 'archive')}
                          className="yw-transition yw-ghost-muted inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[5px] opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                          title="归档会话"
                          aria-label="归档会话"
                        >
                          <IconArchive size={13} />
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}
        {archivedResults.length > 0 && (
          <div className="mt-1">
            <button type="button" data-testid="toggle-archive" aria-expanded={showArchived}
              onClick={() => { setQuery(''); setExpanded(!showArchived) }}
              className="yw-transition yw-ghost-muted flex h-7 w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 text-[12px]">
              <IconChevronRight size={12} className={'yw-transition ' + (showArchived ? 'rotate-90' : '')} />
              已归档
            </button>
            {showArchived && archivedResults.map(thread => (
              <div key={thread.id} className="group yw-fade-in flex h-8 items-center gap-1 px-2 text-[12px] text-[var(--text-secondary)]">
                <span className="min-w-0 flex-1 truncate"
                  title={[projects.find(p => p.id === thread.projectId)?.name, thread.title].join(' · ')}>
                  {thread.title}
                </span>
                <button type="button" className="yw-transition yw-ghost h-6 cursor-pointer rounded-[5px] px-1.5"
                  data-testid={'restore-thread-' + thread.id}
                  onClick={() => { setQuery(''); void manageThread(thread.id, 'restore') }}>恢复</button>
                <button type="button" title="移到回收站" aria-label="移到回收站"
                  data-testid={'trash-thread-' + thread.id} onClick={() => void manageThread(thread.id, 'trash')}
                  className="yw-transition yw-ghost-muted inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[5px] opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
                  <IconClose size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 底部账号与设置入口 */}
      <div
        className="flex shrink-0 items-center px-2 py-2.5"
        style={{ borderTop: '1px solid var(--border-hairline)' }}
      >
        <button
          type="button"
          data-testid="btn-open-settings"
          title="打开设置"
          onClick={() => openSettings('general')}
          className="group yw-transition yw-sidebar-item flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left"
        >
          <UserAvatar
            testId="user-avatar"
            size={30}
            userId={user?.id}
            username={user?.username}
            displayName={account.primaryName}
            avatarDataUrl={settings.userAvatarDataUrl}
            title="在设置中更换头像"
          />
          <div className="min-w-0 flex-1">
            <div
              data-testid="sidebar-account-name"
              className="truncate text-[13px] font-medium leading-[1.3]"
              style={{ color: 'var(--text-primary)' }}
            >
              {account.primaryName}
            </div>
            <div
              data-testid="sidebar-account-sub"
              className="mt-0.5 truncate text-[11.5px] leading-[1.3]"
              style={{ color: 'var(--text-muted)' }}
            >
              {subLabel}
            </div>
          </div>
          <span
            className="yw-transition inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] group-hover:opacity-100"
            style={{ color: 'var(--text-muted)' }}
          >
            <IconSettings size={15} />
          </span>
        </button>
      </div>
    </aside>
  )
}
