/**
 * 左栏（对齐 Codex / Antigravity macOS 原生侧栏结构）：
 * - 顶部 44px 交通灯留白拖拽行 + 右侧收起侧栏图标
 * - 品牌标识 + 一级无框悬停主操作行（「新建会话」「添加工作区」）
 * - 工作区与会话树 + 底部柔和头像与设置入口
 */

import { useEffect, useState } from 'react'
import type { Vendor } from '@yituo-work/core'
import { useWorkbenchStore } from '../stores/workbench'
import { BrandMark } from './BrandMark'
import {
  IconClose,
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
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId)
  const auth = useWorkbenchStore((s) => s.auth)
  const tokens = useWorkbenchStore((s) => s.tokens)
  const settings = useWorkbenchStore((s) => s.settings)
  const addProject = useWorkbenchStore((s) => s.addProject)
  const createThread = useWorkbenchStore((s) => s.createThread)
  const selectThread = useWorkbenchStore((s) => s.selectThread)
  const deleteThread = useWorkbenchStore((s) => s.deleteThread)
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
          onClick={() => projects[0] && void createThread(projects[0].id)}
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
        {projects.map((proj) => {
          const projThreads = threads.filter((t) => t.projectId === proj.id)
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
                      onClick={() => void selectThread(th.id)}
                      className="group yw-transition yw-sidebar-item flex h-8 cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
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
                      </div>
                      {threads.length > 1 && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            void deleteThread(th.id)
                          }}
                          className="yw-transition yw-ghost-muted inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                          title="删除会话"
                          aria-label="删除会话"
                        >
                          <IconClose size={11.5} />
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}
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
