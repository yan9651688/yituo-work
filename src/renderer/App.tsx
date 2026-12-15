/**
 * 易拓·Work 主桌面工作台外壳（三栏骨架 + macOS 标题栏融合 + 主题同步）
 */

import { useEffect, useState } from 'react'
import { AuthGate, ConnectionWait } from './components/AuthGate'
import { BrandMark } from './components/BrandMark'
import { Composer } from './components/Composer'
import { DeskPet } from './components/DeskPet'
import {
  IconClose,
  IconCompress,
  IconMemory,
  IconSidebarLeft,
  IconSidebarRight,
} from './components/Icons'
import { RightPanel } from './components/RightPanel'
import { SettingsModal } from './components/SettingsModal'
import { Sidebar } from './components/Sidebar'
import { Timeline } from './components/Timeline'
import { useWorkbenchStore } from './stores/workbench'

export function App() {
  const ready = useWorkbenchStore((s) => s.ready)
  const auth = useWorkbenchStore((s) => s.auth)
  const settings = useWorkbenchStore((s) => s.settings)
  const pets = useWorkbenchStore((s) => s.pets)
  const snapshot = useWorkbenchStore((s) => s.snapshot)
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId)
  const compactionState = useWorkbenchStore((s) => s.compactionState)
  const compactNotice = useWorkbenchStore((s) => s.compactNotice)
  const sidebarOpen = useWorkbenchStore((s) => s.sidebarOpen)
  const rightOpen = useWorkbenchStore((s) => s.rightOpen)
  const rightTab = useWorkbenchStore((s) => s.rightTab)
  const workerNotice = useWorkbenchStore((s) => s.workerNotice)
  const errorBanner = useWorkbenchStore((s) => s.errorBanner)
  const recoveryNotice = useWorkbenchStore((s) => s.recoveryNotice)

  const init = useWorkbenchStore((s) => s.init)
  const [failed, setFailed] = useState(false)
  const toggleSidebarOpen = useWorkbenchStore((s) => s.toggleSidebarOpen)
  const toggleRightOpen = useWorkbenchStore((s) => s.toggleRightOpen)
  const toggleRightTab = useWorkbenchStore((s) => s.toggleRightTab)
  const compactThread = useWorkbenchStore((s) => s.compactThread)
  const dismissError = useWorkbenchStore((s) => s.dismissError)

  useEffect(() => {
    void init().catch(() => setFailed(true))
  }, [init])

  // 同步浅色 / 深色 / 跟随系统主题
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => {
      const resolved =
        settings.theme === 'system' ? (media.matches ? 'dark' : 'light') : settings.theme
      document.documentElement.setAttribute('data-theme', resolved)
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [settings.theme])

  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 759px)')
    const medium = window.matchMedia('(max-width: 959px)')
    const resize = () => {
      if (narrow.matches) useWorkbenchStore.setState({ sidebarOpen: false })
      if (medium.matches) useWorkbenchStore.setState({ rightOpen: false })
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const s = useWorkbenchStore.getState()
      if (s.settingsOpen) return
      if (medium.matches && s.rightOpen) toggleRightOpen()
      else if (narrow.matches && s.sidebarOpen) toggleSidebarOpen()
    }
    narrow.addEventListener('change', resize)
    medium.addEventListener('change', resize)
    window.addEventListener('keydown', keydown)
    return () => {
      narrow.removeEventListener('change', resize)
      medium.removeEventListener('change', resize)
      window.removeEventListener('keydown', keydown)
    }
  }, [toggleRightOpen, toggleSidebarOpen])

  if (!ready) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-4" style={{ background: 'var(--bg-canvas)' }}>
        <div className="drag-region fixed inset-x-0 top-0 h-[44px]" />
        <BrandMark size={36} />
        <ConnectionWait>
          {failed ? (
            <button
              type="button"
              className="yw-transition yw-btn-secondary h-9 cursor-pointer rounded-[10px] px-4 text-[13px]"
              onClick={() => {
                setFailed(false)
                void init().catch(() => setFailed(true))
              }}
            >
              重试启动
            </button>
          ) : (
            <span role="status" className="text-[13px]" style={{ color: 'var(--text-secondary)' }}>正在打开…</span>
          )}
        </ConnectionWait>
      </div>
    )
  }

  if (auth.phase !== 'authenticated') {
    return <AuthGate />
  }

  const diffCount = snapshot?.diffs.length ?? 0
  const isRunning = Boolean(snapshot?.isRunning)
  const empty = !snapshot?.entries.length && !isRunning
  const isCompacting = Boolean(compactionState.active && compactionState.threadId === activeThreadId)

  return (
    <div className="flex h-full w-full overflow-hidden" style={{ background: 'var(--bg-app)' }}>
      {sidebarOpen && <button className="yw-screen yw-screen-left" type="button" aria-label="收起侧栏" onClick={toggleSidebarOpen} />}
      {sidebarOpen && <Sidebar />}

      {/* 中栏：极简顶栏 + 时间线 + 底部悬浮 Composer */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden" style={{ background: 'var(--bg-app)' }}>
        <header
          className="drag-region flex shrink-0 items-center justify-between gap-2 pr-3"
          style={{
            height: 'var(--header-h)',
            borderBottom: '1px solid var(--border-hairline)',
            paddingLeft: sidebarOpen ? '16px' : '82px',
          }}
        >
          <div className="no-drag flex min-w-0 items-center gap-2">
            {!sidebarOpen && (
              <button
                type="button"
                data-testid="btn-toggle-sidebar"
                onClick={toggleSidebarOpen}
                className="yw-transition yw-ghost-muted inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px]"
                title="展开侧栏"
                aria-label="展开侧栏"
              >
                <IconSidebarLeft size={15} />
              </button>
            )}
            <span
              data-testid="active-thread-title"
              className="truncate text-[13px] font-medium tracking-[-0.01em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {snapshot?.thread.title || '新会话'}
            </span>
          </div>

          <div className="no-drag flex shrink-0 items-center gap-0.5">
            {workerNotice && (
              <span
                data-testid="worker-notice"
                className="mr-1.5 rounded-full px-2.5 py-0.5 text-[11.5px]"
                style={{ background: 'var(--status-warn-bg)', color: 'var(--status-warn-fg)' }}
              >
                {workerNotice}
              </span>
            )}

            {compactNotice && (
              <span
                key={compactNotice.seq}
                data-testid="compact-notice"
                className="yw-compact-enter mr-1.5 rounded-full px-2.5 py-0.5 text-[11.5px]"
                style={{
                  background:
                    compactNotice.kind === 'success'
                      ? 'var(--status-ok-bg)'
                      : compactNotice.kind === 'warn'
                        ? 'var(--status-warn-bg)'
                        : 'var(--bg-subtle)',
                  color:
                    compactNotice.kind === 'success'
                      ? 'var(--status-ok-fg)'
                      : compactNotice.kind === 'warn'
                        ? 'var(--status-warn-fg)'
                        : 'var(--text-secondary)',
                }}
              >
                {compactNotice.text}
              </span>
            )}

            {!!snapshot && snapshot.entries.length > 2 && <button
              type="button"
              data-testid="btn-compact"
              aria-label="压缩"
              data-compacting={isCompacting ? 'true' : 'false'}
              data-active={isCompacting ? 'true' : 'false'}
              disabled={isCompacting || isRunning}
              onClick={() => void compactThread()}
              className="yw-transition yw-ghost inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-[12px] font-normal disabled:cursor-default disabled:opacity-50"
              title={isRunning ? '生成中暂不可压缩' : isCompacting ? '正在压缩上下文' : '压缩早期上下文（/compact）'}
            >
              <IconCompress size={13.5} className={isCompacting ? 'yw-compress-active' : undefined} />
              <span>{isCompacting ? '压缩中' : '压缩'}</span>
            </button>}

            <button
              type="button"
              data-testid="btn-toggle-memory"
              data-active={rightOpen && rightTab === 'memory' ? 'true' : 'false'}
              onClick={() => toggleRightTab('memory')}
              className="yw-transition yw-ghost inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-[12px] font-normal"
              title="记忆面板"
              aria-label="记忆"
            >
              <IconMemory size={13.5} />
              <span>记忆</span>
            </button>

            {diffCount > 0 && <button
              type="button"
              data-testid="btn-toggle-right"
              data-active={rightOpen && rightTab === 'diff' ? 'true' : 'false'}
              onClick={() => toggleRightTab('diff')}
              className="yw-transition yw-ghost inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-[12px] font-normal"
              title="切换审阅面板"
              aria-label="审阅"
            >
              <IconSidebarRight size={14.5} />
              <span>审阅</span>
              {diffCount > 0 && (
                <span
                  className="inline-flex h-[16px] min-w-[16px] items-center justify-center rounded-full px-1 font-mono text-[10.5px] font-medium"
                  style={{
                    background: 'var(--bg-active)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {diffCount}
                </span>
              )}
            </button>}
          </div>
        </header>

        {(errorBanner || recoveryNotice) && (
          <div
            className="flex items-center justify-between gap-3 px-4 py-2 text-[12px]"
            style={errorBanner
              ? { background: 'var(--status-err-bg)', color: 'var(--status-err-fg)' }
              : { background: 'var(--status-warn-bg)', color: 'var(--status-warn-fg)' }}
          >
            <span role="alert" className="min-w-0 [overflow-wrap:anywhere]">{errorBanner || recoveryNotice}</span>
            <button
              type="button"
              onClick={dismissError}
              aria-label={errorBanner ? '关闭错误提示' : '关闭恢复提示'}
              className="yw-transition inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] bg-transparent opacity-80 hover:opacity-100"
              style={{ border: 'none', color: 'inherit' }}
            >
              <IconClose size={13} />
            </button>
          </div>
        )}

        <section key={activeThreadId} className="yw-task relative flex min-h-0 flex-1 flex-col" data-empty={empty}>
          <div
            data-pet-dock={settings.petEnabled && pets.length > 0 ? settings.petSize : 'off'}
            className={empty ? 'absolute inset-0' : 'relative flex min-h-0 flex-1 flex-col overflow-hidden'}
          >
            <Timeline />
            <DeskPet />
          </div>
          <Composer empty={empty} />
        </section>
      </main>

      {rightOpen && <button className="yw-screen yw-screen-right" type="button" aria-label="收起面板" onClick={toggleRightOpen} />}
      {rightOpen && <RightPanel key={activeThreadId} />}

      <SettingsModal />
    </div>
  )
}
