import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import graph from '../../design/architecture.json'
import { homepage, repository, version } from '../../package.json'

const read = (file: string) => readFileSync(resolve(import.meta.dirname, '../..', file), 'utf8')
const mac = `YituoWork-${version}-mac-arm64`
const win = `YituoWork-${version}-win-x64.exe`
const diagram = `Work-${version}-architecture.zip`

it.each([
  ['README.md', [mac + '.dmg', win, diagram]],
  ['README_EN.md', [mac + '.dmg', win, diagram]],
  ['docs/installation.md', [mac + '.dmg', mac + '.zip', win, 'SHA256SUMS.txt']],
  ['docs/architecture.md', [diagram]],
] as const)('%s 的下载链接与安装包版本一致', (file, artifacts) => {
  const links = [...read(file).matchAll(/\]\((https:\/\/[^)\s]+\/releases\/download\/[^)\s]+)\)/g)]
  expect(new Set(links.map(match => match[1]))).toEqual(
    new Set(artifacts.map(name => `${homepage}/releases/download/v${version}/${name}`)),
  )
})

it('图与架构说明引用同一个源码快照', () => {
  const { revision, url } = graph.meta.repository
  expect(graph.meta.title.endsWith(` ${version}`)).toBe(true)
  expect(url).toBe(repository.url)
  expect(revision).toMatch(/^[0-9a-f]{40}$/)
  const guide = read('docs/architecture.md')
  expect(guide).toContain(`${homepage}/tree/${revision}`)
  const references = [...guide.matchAll(/\/blob\/([^/\s]+)\/[^)\s]+#L\d+/g)]
  expect(new Set(references.map(match => match[1]))).toEqual(new Set([revision]))
})

it('架构图的每个视图都能沿图中的连线走通', () => {
  const nodes = new Set(graph.components.map(node => node.id))
  expect(nodes.size).toBe(graph.components.length)
  const neighbors = new Map([...nodes].map(id => [id, new Set<string>()]))
  for (const edge of graph.connections) {
    expect(nodes.has(edge.from) && nodes.has(edge.to), edge.id).toBe(true)
    neighbors.get(edge.from)!.add(edge.to)
    neighbors.get(edge.to)!.add(edge.from)
  }
  expect(graph.meta.views.length).toBeGreaterThan(0)
  for (const { focus, label } of graph.meta.views) {
    expect(focus.length, label).toBeGreaterThan(0)
    expect(focus.every(id => nodes.has(id)), label).toBe(true)
    const seen = new Set(focus.slice(0, 1))
    for (const id of seen) {
      for (const next of neighbors.get(id) ?? []) if (focus.includes(next)) seen.add(next)
    }
    expect(seen, label).toEqual(new Set(focus))
  }
})
