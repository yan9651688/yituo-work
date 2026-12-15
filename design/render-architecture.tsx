import { readFileSync, copyFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  IconArchive, IconArrowUp, IconBolt, IconCheck, IconCompress, IconGrid,
  IconMemory, IconRefresh, IconSettings, IconSidebarLeft, IconSlash,
} from '../src/renderer/components/Icons'
import graph from './architecture.json'

function LockIcon({size = 20}: {size?: number}) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4}
    strokeLinejoin="round" strokeLinecap="round">
    <path d="M4.8 7V4.8a3.2 3.2 0 0 1 6.4 0V7M8 10v1.8"/>
    <rect x={2.7} y={7} width={10.6} height={7.4} rx={1.6}/>
  </svg>
}

const root = resolve(import.meta.dirname, '..')
const logo = 'data:image/png;base64,' + readFileSync(resolve(root, 'build/icon.png')).toString('base64')
const labels: Record<string, [typeof IconGrid, string, string]> = {
  desktop: [IconSidebarLeft, 'Workspace', 'Input and approvals'],
  host: [IconSettings, 'Main process', 'Sessions and connections'],
  storage: [LockIcon, 'Connections', 'Async reads and recovery'],
  engine: [IconBolt, 'Task engine', 'Isolated worker process'],
  access: [IconCheck, 'Tool checks', 'Scope and approval'],
  tools: [IconSlash, 'Four tools', 'read · write · edit · bash'],
  memory: [IconMemory, 'Memory', 'Global and project notes'],
  context: [IconCompress, 'Continuity', 'Task state and summaries'],
  history: [IconArchive, 'Local history', 'Messages and usage'],
  selection: [IconGrid, 'Routing', 'Answer or delegate'],
  protocol: [IconRefresh, 'Adapters', 'History and tool results'],
  remote: [IconArrowUp, 'Model service', 'Selected endpoint'],
}
const verbs: Record<string, string> = {
  '读取与保存': 'Load / save',
  'IPC': 'IPC', '派发任务': 'Dispatch', '工具调用': 'Call', '允许后': 'Allowed',
  '整理上下文': 'Context', '按需读写': 'Get / set', '读写记录': 'Read / log',
  '选择模型': 'Choose', '选定连接': 'Connect', '模型请求': 'Request',
}
const width = 1240
const height = 602
const nodes = graph.components.map(node => ({
  ...node, x: node.pos[0]! + 79, y: node.pos[1]! + 94,
}))
const nodeById = new Map(nodes.map(node => [node.id, node]))

function overview(en: boolean, dark: boolean) {
  const ink = dark ? '#eef4ff' : '#152746'
  const muted = dark ? '#b3c2da' : '#485e7b'
  const border = dark ? '#344862' : '#d4deed'
  const surface = dark ? '#172339' : '#ffffff'
  const background = dark ? '#0e1829' : '#f6f9fd'
  const blue = dark ? '#88beff' : '#155cc0'
  const purple = dark ? '#c0aaff' : '#7151bc'
  const green = dark ? '#58debf' : '#067960'
  const line = dark ? '#738eae' : '#7991b1'
  return <svg xmlns="http://www.w3.org/2000/svg" width={width} height={height} fill={ink}
    style={{fontFamily: '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'}}>
    <rect width={width} height={height} rx={24} fill={background} />
    <image x={30} y={18} width={46} height={46} href={logo} />
    <text x={86} y={49} fontSize={23} fontWeight={650}>{en ? graph.meta.title.replace('易拓','Yituo') : graph.meta.title}</text>
    <text x={width-32} y={48} fontSize={17} textAnchor="end" fill={muted}>
      {en ? 'How a task runs' : '一次任务的执行路径'}
    </text>
    <path d="M32 79H1208" stroke={border} />
    {graph.connections.map(edge => {
      const from = nodeById.get(edge.from)!
      const to = nodeById.get(edge.to)!
      if (from.x !== to.x && from.y !== to.y) throw Error('Expected an aligned connection: ' + edge.id)
      const horizontal = from.y === to.y
      const dx = Math.sign(to.x - from.x)
      const dy = Math.sign(to.y - from.y)
      const x = (from.x + to.x) / 2
      const y = (from.y + to.y) / 2
      const length = horizontal ? Math.abs(to.x - from.x) - 168 : Math.abs(to.y - from.y) - 92
      const accent = edge.variant === 'security' ? green : line
      const word = en ? verbs[edge.label] : edge.label
      if (!word || length < 66) throw Error('Check label and spacing: ' + edge.id)
      return <g key={edge.id} transform={`translate(${x} ${y})`}>
        <g transform={`rotate(${Math.atan2(dy, dx)*180/Math.PI})`}>
          <path stroke={accent} strokeWidth={1.8} d={`M${-length/2} 0h${length-7}`} />
          <path fill={accent} d={`M${length/2-1} 0l-9 -5v10Z`} />
        </g>
        <text fontSize={en ? 12 : 13} fontWeight={500} x={horizontal ? 0 : 12} y={horizontal ? -10 : 5}
          fill={muted} textAnchor={horizontal ? 'middle' : 'start'}>{word}</text>
      </g>
    })}
    {nodes.map(node => {
      const [Icon, title, detail] = labels[node.id]!
      const center = node.id === 'engine'
      const accent = node.type === 'database' ? purple : node.type === 'security' || node.id === 'tools' ? green : blue
      return <g key={node.id} transform={`translate(${node.x} ${node.y})`}>
        <rect x={-84} y={-46} width={168} height={92} rx={15} fill={center ? '#205ec6' : surface}
          stroke={center ? '#205ec6' : border} strokeDasharray={node.id === 'remote' ? '5 4' : undefined} strokeWidth={1.5}/>
        <g transform="translate(-10 -36)" color={center ? '#fff' : accent}><Icon size={20}/></g>
        <text data-limit="154" textAnchor="middle" y={7} fontSize={en ? 17 : 18} fontWeight={600} fill={center ? '#fff' : ink}>
          {en ? title : node.label}
        </text>
        <text data-limit="156" textAnchor="middle" y={29} fontSize={en ? 12 : 13} fill={center ? '#e6efff' : muted}>
          {en ? detail : node.sublabel}
        </text>
      </g>
    })}
    <text x={40} y={height-42} fontSize={15} fill={muted}>{en ? 'The desktop checks every tool call locally.' : '模型提出操作，客户端检查并执行。'}</text>
  </svg>
}

const args = ['--disable-gpu-rasterization']
const browser = await chromium.launch({ channel: 'chrome', args }).catch(() => chromium.launch({ args }))
try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 })
  for (const en of [false, true]) for (const mode of ['light','dark']) {
    await page.setContent('<style>body{margin:0}svg{display:block}</style>' + renderToStaticMarkup(overview(en, mode === 'dark')))
    await page.evaluate(async () => {
      await document.fonts.ready
      await document.querySelector('image')!.decode()
    })
    const overflow = await page.locator('text[data-limit]').evaluateAll(list =>
      list.filter(node => (node as SVGTextElement).getComputedTextLength() > Number(node.getAttribute('data-limit'))).map(node => node.textContent))
    if (overflow.length) throw Error('Text overflow: ' + overflow.join(', '))
    const path = resolve(root, `docs/assets/architecture-${en ? 'en-' : ''}${mode}.png`)
    await page.screenshot({ path, omitBackground: true })
    if (!en) copyFileSync(path, resolve(root, `design/work-architecture-${mode}.png`))
  }
} finally {
  await browser.close()
}
