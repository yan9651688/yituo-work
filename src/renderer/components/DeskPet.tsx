/**
 * 原生 Codex 桌宠组件：
 * - 100% 对齐 Codex 精灵表 8 列网格逐帧渲染公式（v1: 9 行 / v2: 11 行，192/208 宽高比）
 * - 实时联动会话运行、工具审批、异常中止、Diff 审阅、任务完成与模型切换状态机
 * - 无侵入停靠在中栏悬浮 Composer 上方右侧，仅桌宠本体响应指针事件，支持拖拽偏移、单击互动、双击/右键或角标直达桌宠设置
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import type { PetItem, PetSize } from '../../shared/types'
import { useWorkbenchStore } from '../stores/workbench'
import { IconGrid } from './Icons'

export const PET_ROWS = [
  { row: 0, key: 'idle', label: '待机', frames: 6, duration: 1600 },
  { row: 1, key: 'runRight', label: '向右跑', frames: 8, duration: 760 },
  { row: 2, key: 'runLeft', label: '向左跑', frames: 8, duration: 760 },
  { row: 3, key: 'wave', label: '挥手', frames: 4, duration: 850 },
  { row: 4, key: 'jump', label: '跳跃', frames: 5, duration: 820 },
  { row: 5, key: 'sad', label: '失落', frames: 8, duration: 1200 },
  { row: 6, key: 'wait', label: '等待', frames: 6, duration: 1250 },
  { row: 7, key: 'work', label: '工作', frames: 6, duration: 840 },
  { row: 8, key: 'review', label: '审阅', frames: 6, duration: 1050 },
] as const

const PET_SIZE_WIDTH: Record<PetSize, number> = {
  sm: 56,
  md: 72,
  lg: 92,
}

export interface PetSpriteProps {
  pet: PetItem
  row?: number
  width: number
  active?: boolean
  className?: string
}

export function PetSprite({ pet, row = 0, width, active = true, className }: PetSpriteProps) {
  const rowCount = pet.spriteVersion === 2 ? 11 : 9
  const safeRow = Math.max(0, Math.min(row, PET_ROWS.length - 1))
  const anim = PET_ROWS[safeRow] ?? PET_ROWS[0]

  const style = {
    width: `${width}px`,
    backgroundImage: active ? `url("${pet.spriteUrl}")` : undefined,
    backgroundSize: `800% ${rowCount * 100}%`,
    backgroundPositionY: `${(safeRow * 100) / (rowCount - 1)}%`,
    '--pet-last': `${(anim.frames * 100) / 7}%`,
    animation: active
      ? `yw-pet-play ${anim.duration}ms steps(${anim.frames}, end) infinite`
      : 'none',
    animationPlayState: active ? 'running' : 'paused',
  } as CSSProperties

  return (
    <span
      role="img"
      aria-label={`${pet.displayName} · ${anim.label}`}
      className={className ? `yw-pet-sprite ${className}` : 'yw-pet-sprite'}
      style={style}
    />
  )
}

interface DragSession {
  pointerId: number
  startX: number
  startY: number
  originX: number
  originY: number
  lastX: number
  moved: boolean
}

export function DeskPet() {
  const pets = useWorkbenchStore((s) => s.pets)
  const settings = useWorkbenchStore((s) => s.settings)
  const snapshot = useWorkbenchStore((s) => s.snapshot)
  const activeTools = useWorkbenchStore((s) => s.activeTools)
  const pendingApproval = useWorkbenchStore((s) => s.pendingApproval)
  const errorBanner = useWorkbenchStore((s) => s.errorBanner)
  const rightOpen = useWorkbenchStore((s) => s.rightOpen)
  const rightTab = useWorkbenchStore((s) => s.rightTab)
  const petSignal = useWorkbenchStore((s) => s.petSignal)
  const openSettings = useWorkbenchStore((s) => s.openSettings)

  const pet = useMemo(
    () =>
      pets.find((p) => p.id === settings.petId) ??
      pets.find((p) => p.id === 'guga') ??
      pets[0] ??
      null,
    [pets, settings.petId],
  )

  const widthPx = PET_SIZE_WIDTH[settings.petSize] ?? PET_SIZE_WIDTH.md
  const heightPx = Math.round((widthPx * 208) / 192)

  const boundsRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragSession | null>(null)
  const justDraggedRef = useRef<boolean>(false)
  const impulseTimerRef = useRef<number | null>(null)
  const bubbleTimerRef = useRef<number | null>(null)
  const lastSignalSeqRef = useRef<number>(petSignal?.seq ?? 0)
  const prevBusyRef = useRef<boolean>(false)

  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [dragDir, setDragDir] = useState<'left' | 'right' | null>(null)
  const [impulseRow, setImpulseRow] = useState<3 | 4 | null>(null)
  const [bubble, setBubble] = useState<string | null>(null)
  const [reviewPose, setReviewPose] = useState(true)

  const isWaiting = Boolean(pendingApproval)
  const isWorking = Boolean(snapshot?.isRunning || activeTools.length > 0)

  const isErrorOrAborted = useMemo(() => {
    if (errorBanner) return true
    const entries = snapshot?.entries ?? []
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (!entry) continue
      if (entry.type === 'message') {
        return (
          entry.message.role === 'assistant' &&
          (entry.message.stopReason === 'error' || entry.message.stopReason === 'aborted')
        )
      }
    }
    return false
  }, [errorBanner, snapshot?.entries])

  const isReviewing = Boolean(
    !isWaiting &&
      !isWorking &&
      !isErrorOrAborted &&
      rightOpen &&
      rightTab === 'diff' &&
      (snapshot?.diffs.length ?? 0) > 0,
  )

  const statusBubbleText = isWaiting
    ? '待确认'
    : isWorking
      ? '工作中'
      : isErrorOrAborted
        ? '出错了'
        : isReviewing
          ? '审阅中'
          : '已就绪'

  const triggerImpulse = useCallback((row: 3 | 4, message?: string) => {
    if (impulseTimerRef.current !== null) window.clearTimeout(impulseTimerRef.current)
    setImpulseRow(row)
    impulseTimerRef.current = window.setTimeout(() => {
      setImpulseRow(null)
      impulseTimerRef.current = null
    }, 2200)

    if (message) {
      if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current)
      setBubble(message)
      bubbleTimerRef.current = window.setTimeout(() => {
        setBubble(null)
        bubbleTimerRef.current = null
      }, 1800)
    }
  }, [])

  // 清理定时器
  useEffect(() => {
    return () => {
      if (impulseTimerRef.current !== null) window.clearTimeout(impulseTimerRef.current)
      if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current)
    }
  }, [])

  // 进入运行或审批态时立刻结束旧的临时庆祝动作，保证状态机及时响应
  useEffect(() => {
    const busy = isWaiting || isWorking
    if (busy && !prevBusyRef.current) {
      if (impulseTimerRef.current !== null) {
        window.clearTimeout(impulseTimerRef.current)
        impulseTimerRef.current = null
      }
      setImpulseRow(null)
    }
    prevBusyRef.current = busy
  }, [isWaiting, isWorking])

  // 响应任务完成 / 切模型 / 换宠信号
  useEffect(() => {
    if (!petSignal || petSignal.seq === lastSignalSeqRef.current) return
    lastSignalSeqRef.current = petSignal.seq
    if (isWaiting || isWorking) return
    if (petSignal.kind === 'jump') {
      triggerImpulse(4, '已完成')
    } else {
      triggerImpulse(3, '已切换')
    }
  }, [petSignal, isWaiting, isWorking, triggerImpulse])

  // 审阅态下自然交替 Row 8（审阅）与 Row 0（待机）
  useEffect(() => {
    if (!isReviewing) {
      setReviewPose(true)
      return
    }
    setReviewPose(true)
    const timer = window.setInterval(() => {
      setReviewPose((v) => !v)
    }, 6500)
    return () => window.clearInterval(timer)
  }, [isReviewing])

  const clampOffset = useCallback(
    (x: number, y: number) => {
      const rect = boundsRef.current?.getBoundingClientRect()
      if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 }
      const minX = Math.min(0, -(rect.width - widthPx - 28))
      const maxX = 4
      const minY = Math.min(0, -(rect.height - heightPx - 24))
      const maxY = 2
      return {
        x: Math.max(minX, Math.min(maxX, x)),
        y: Math.max(minY, Math.min(maxY, y)),
      }
    },
    [widthPx, heightPx],
  )

  // 窗口或尺寸档位变化时重新约束偏移，保证 960×700 窄窗下永不越界或重叠
  useEffect(() => {
    const node = boundsRef.current
    if (!node) return
    const observer = new ResizeObserver(() => {
      setOffset((prev) => {
        const next = clampOffset(prev.x, prev.y)
        return next.x === prev.x && next.y === prev.y ? prev : next
      })
    })
    observer.observe(node)
    setOffset((prev) => clampOffset(prev.x, prev.y))
    return () => observer.disconnect()
  }, [clampOffset])

  if (!settings.petEnabled || !pet) return null

  const activeRow =
    dragging && dragDir
      ? dragDir === 'right'
        ? 1
        : 2
      : impulseRow !== null
        ? impulseRow
        : isWaiting
          ? 6
          : isWorking
            ? 7
            : isErrorOrAborted
              ? 5
              : isReviewing
                ? reviewPose
                  ? 8
                  : 0
                : 0

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    justDraggedRef.current = false
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: offset.x,
      originY: offset.y,
      lastX: e.clientX,
      moved: false,
    }
  }

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const sess = dragRef.current
    if (!sess || sess.pointerId !== e.pointerId) return
    const dx = e.clientX - sess.startX
    const dy = e.clientY - sess.startY
    if (!sess.moved && Math.hypot(dx, dy) > 5) {
      sess.moved = true
      setDragging(true)
    }
    if (sess.moved) {
      const stepX = e.clientX - sess.lastX
      if (Math.abs(stepX) >= 2) {
        setDragDir(stepX > 0 ? 'right' : 'left')
      }
      sess.lastX = e.clientX
      setOffset(clampOffset(sess.originX + dx, sess.originY + dy))
    }
  }

  const finishPointer = (e: PointerEvent<HTMLDivElement>): void => {
    const sess = dragRef.current
    if (!sess || sess.pointerId !== e.pointerId) return
    dragRef.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    if (sess.moved) {
      justDraggedRef.current = true
    }
    setDragging(false)
    setDragDir(null)
  }

  const handleClick = (): void => {
    if (justDraggedRef.current) {
      justDraggedRef.current = false
      return
    }
    triggerImpulse(4, statusBubbleText)
  }

  return (
    <div
      ref={boundsRef}
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden select-none"
    >
      <div
        className="absolute right-3.5 bottom-1"
        style={{
          transform: `translate3d(${offset.x}px, ${offset.y}px, 0)`,
          willChange: dragging ? 'transform' : undefined,
        }}
      >
        <div className="yw-pet-dock-scaler relative flex flex-col items-end">
          {bubble && (
            <div
              data-testid="desk-pet-bubble"
              className="yw-pet-bubble pointer-events-none mb-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11.5px] font-medium"
              style={{
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border-hairline)',
                boxShadow: 'var(--shadow-chip)',
                color: 'var(--text-primary)',
              }}
            >
              {bubble}
            </div>
          )}

          <div
            data-testid="desk-pet"
            data-pet-id={pet.id}
            data-pet-row={activeRow}
            role="button"
            tabIndex={0}
            aria-label={`${pet.displayName}，${statusBubbleText}`}
            title={`${pet.displayName} · ${statusBubbleText}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishPointer}
            onPointerCancel={finishPointer}
            onClick={handleClick}
            onDoubleClick={(e) => {
              e.stopPropagation()
              openSettings('pets')
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              openSettings('pets')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                triggerImpulse(4, statusBubbleText)
              }
            }}
            className="group yw-pet-shell pointer-events-auto relative outline-none"
            style={{
              cursor: dragging ? 'grabbing' : 'grab',
              touchAction: 'none',
            }}
          >
            <PetSprite pet={pet} row={activeRow} width={widthPx} active />

            <button
              type="button"
              data-testid="btn-pet-picker"
              title="更换桌宠"
              aria-label="更换桌宠"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                openSettings('pets')
              }}
              className="yw-transition absolute -top-1 -right-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full opacity-0 hover:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              style={{
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-secondary)',
                boxShadow: 'var(--shadow-chip)',
                padding: 0,
              }}
            >
              <IconGrid size={10.5} />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
