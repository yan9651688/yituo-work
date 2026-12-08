/**
 * 易拓·Work 统一 1.5px 精细描边 SVG 图标库
 * 风格对齐 Apple SF Symbols / Lucide：统一 16×16 视觉网格、圆润端帽与拐角、继承 currentColor
 */

import type { SVGProps } from 'react'

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'width' | 'height'> {
  size?: number
  strokeWidth?: number
}

function baseProps(size: number, strokeWidth: number, rest: Omit<SVGProps<SVGSVGElement>, 'width' | 'height'>) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
    ...rest,
  }
}

/** 左侧栏开关（Apple SF Symbols sidebar.left） */
export function IconSidebarLeft({ size = 16, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="2" y="2.75" width="12" height="10.5" rx="2.25" />
      <line x1="5.75" y1="2.75" x2="5.75" y2="13.25" />
    </svg>
  )
}

/** 右侧审阅栏开关（Apple SF Symbols sidebar.right） */
export function IconSidebarRight({ size = 16, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="2" y="2.75" width="12" height="10.5" rx="2.25" />
      <line x1="10.25" y1="2.75" x2="10.25" y2="13.25" />
    </svg>
  )
}

/** 新建会话（Codex / macOS 风格方框笔） */
export function IconSquarePen({ size = 15, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M8.5 2.75H4.25A1.5 1.5 0 0 0 2.75 4.25v7.5a1.5 1.5 0 0 0 1.5 1.5h7.5a1.5 1.5 0 0 0 1.5-1.5V7.5" />
      <path d="M11.65 2.35a1.2 1.2 0 0 1 1.7 1.7L8.1 9.3l-2.1.45.45-2.1 5.2-5.3Z" />
    </svg>
  )
}

/** 添加工作区（文件夹 + 加号） */
export function IconFolderPlus({ size = 15, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M2.25 4.5A1.5 1.5 0 0 1 3.75 3h2.4c.38 0 .74.18.97.48l.63.84c.23.3.59.48.97.48h3.53a1.5 1.5 0 0 1 1.5 1.5v5.45a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5V4.5Z" />
      <path d="M8 7.1v3.3M6.35 8.75h3.3" />
    </svg>
  )
}

/** 精细加号 */
export function IconPlus({ size = 14, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  )
}

/** 细腻关闭叉 */
export function IconClose({ size = 14, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" />
    </svg>
  )
}

/** 精致发送上箭头 */
export function IconArrowUp({ size = 15, strokeWidth = 1.8, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M8 12.25V3.75" />
      <path d="M4.25 7.25 8 3.5l3.75 3.75" />
    </svg>
  )
}

/** 圆角停止方块 */
export function IconStop({ size = 14, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      {...rest}
    >
      <rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.75" />
    </svg>
  )
}

/** 附件回形针 */
export function IconPaperclip({ size = 15, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M11.55 5.1 6.5 10.15a1.75 1.75 0 0 1-2.48-2.48l5.3-5.3a3 3 0 0 1 4.24 4.24l-5.65 5.65a4.25 4.25 0 0 1-6.01-6.01l4.95-4.95" />
    </svg>
  )
}

/** 向下折角箭头 */
export function IconChevronDown({ size = 13, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M4.5 6.25 8 9.75l3.5-3.5" />
    </svg>
  )
}

/** 向右折角箭头 */
export function IconChevronRight({ size = 13, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M6.25 4.5 9.75 8l-3.5 3.5" />
    </svg>
  )
}

/** 精致勾选 */
export function IconCheck({ size = 13, strokeWidth = 1.65, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M3.5 8.35 6.5 11.35l6-6.5" />
    </svg>
  )
}

/** 设置齿轮 */
export function IconSettings({ size = 15, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <circle cx="8" cy="8" r="2.15" />
      <path d="M12.95 9.75a1.1 1.1 0 0 0 .22 1.22l.04.04a1.33 1.33 0 0 1-1.88 1.88l-.04-.04a1.1 1.1 0 0 0-1.22-.22 1.1 1.1 0 0 0-.67 1.01v.11a1.33 1.33 0 1 1-2.66 0v-.06a1.1 1.1 0 0 0-.72-1.01 1.1 1.1 0 0 0-1.22.22l-.04.04a1.33 1.33 0 1 1-1.88-1.88l.04-.04a1.1 1.1 0 0 0 .22-1.22 1.1 1.1 0 0 0-1.01-.67h-.11a1.33 1.33 0 1 1 0-2.66h.06a1.1 1.1 0 0 0 1.01-.72 1.1 1.1 0 0 0-.22-1.22l-.04-.04a1.33 1.33 0 1 1 1.88-1.88l.04.04a1.1 1.1 0 0 0 1.22.22h.05a1.1 1.1 0 0 0 .67-1.01v-.11a1.33 1.33 0 1 1 2.66 0v.06a1.1 1.1 0 0 0 .67 1.01 1.1 1.1 0 0 0 1.22-.22l.04-.04a1.33 1.33 0 1 1 1.88 1.88l-.04.04a1.1 1.1 0 0 0-.22 1.22v.05a1.1 1.1 0 0 0 1.01.67h.11a1.33 1.33 0 1 1 0 2.66h-.06a1.1 1.1 0 0 0-1.01.67Z" />
    </svg>
  )
}

/** 搜索放大镜 */
export function IconSearch({ size = 14, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <circle cx="7.25" cy="7.25" r="4.25" />
      <path d="M10.45 10.45 13.5 13.5" />
    </svg>
  )
}

/** 桌宠画廊四格图标 */
export function IconGrid({ size = 11, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="2.5" y="2.5" width="4.25" height="4.25" rx="1.1" />
      <rect x="9.25" y="2.5" width="4.25" height="4.25" rx="1.1" />
      <rect x="2.5" y="9.25" width="4.25" height="4.25" rx="1.1" />
      <rect x="9.25" y="9.25" width="4.25" height="4.25" rx="1.1" />
    </svg>
  )
}

/** 刷新环箭 */
export function IconRefresh({ size = 13, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M13 8a5 5 0 0 1-8.54 3.54M3 8a5 5 0 0 1 8.54-3.54" />
      <path d="M11.6 2.5v2.35H9.25M4.4 13.5v-2.35h2.35" />
    </svg>
  )
}

/** 压缩上下文图标 */
export function IconCompress({ size = 14, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M3 8h10" />
      <path d="M8 2.5v3.25M6.25 4.25 8 6l1.75-1.75" />
      <path d="M8 13.5v-3.25M6.25 11.75 8 10l1.75 1.75" />
    </svg>
  )
}

/** 记忆书签图标 */
export function IconMemory({ size = 14, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M4.25 2.75h7.5a1 1 0 0 1 1 1v9.5L8 10.6l-4.75 2.65v-9.5a1 1 0 0 1 1-1Z" />
    </svg>
  )
}

/** 斜杠命令图标 */
export function IconSlash({ size = 14, strokeWidth = 1.65, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M10.5 3 5.5 13" />
    </svg>
  )
}

/** Skill 闪电触发图标 */
export function IconBolt({ size = 13, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M8.85 2.25 4.25 8.5h3.5l-.6 5.25 4.6-6.25h-3.5l.6-5.25Z" />
    </svg>
  )
}

/** 归档折层图标 */
export function IconArchive({ size = 13, strokeWidth = 1.5, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="2.25" y="2.75" width="11.5" height="3" rx="1" />
      <path d="M3.25 5.75v6a1.5 1.5 0 0 0 1.5 1.5h6.5a1.5 1.5 0 0 0 1.5-1.5v-6" />
      <path d="M6.5 8.75h3" />
    </svg>
  )
}
