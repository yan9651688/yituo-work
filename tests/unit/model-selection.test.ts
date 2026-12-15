import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AppStateStore, DEFAULT_SETTINGS } from '../../src/main/state'
import { inferModelDescriptor } from '../../packages/core/src'
import { threadSelection } from '../../src/shared/model-selection'

it('自动会话即使只剩同名的其他连接，也不能把它预选给手动模式', () => {
  const id = 'claude-sonnet-4-6'
  const old = inferModelDescriptor({ id }, {
    id: 'old', label: '普通', group: 'default', source: 'manual', apiKey: 'dummy', baseUrl: 'https://example.org',
  })!
  const chosen = { ...old, tokenId: 'selected' }
  const settings = { ...DEFAULT_SETTINGS, preferredBrainModelId: id, preferredBrainTokenId: 'selected' }
  const thread = {
    id: 'one', projectId: 'p', title: 'test', sessionPath: 'a', updatedAt: '', messageCount: 1,
    selection: { modelId: id, tokenId: 'old', routingMode: 'auto' as const, thinkingLevel: 'off' as const },
  }
  expect(threadSelection([old], thread, settings).selectedTokenId).toBe('')
  expect(threadSelection([old, chosen], thread, settings).selectedTokenId).toBe('selected')
  expect(threadSelection([old, chosen], { ...thread,
    selection: { ...thread.selection, routingMode: 'manual' },
  }, settings).selectedTokenId).toBe('old')
})

it('仅修改主型号时清空旧连接，重启与无关设置保留已选连接', () => {
  const home = mkdtempSync(join(tmpdir(), 'work-brain-'))
  try {
    const store = new AppStateStore(home)
    const selection = { preferredBrainModelId: 'claude-sonnet-4-6', preferredBrainTokenId: 'official' }
    store.updateSettings(selection)
    const restart = new AppStateStore(home)
    expect(restart.updateSettings({ theme: 'light' })).toMatchObject(selection)
    expect(restart.updateSettings({ preferredBrainModelId: 'other' }).preferredBrainTokenId).toBe('')
    restart.updateSettings(selection)
    expect(restart.updateSettings({ preferredBrainModelId: '' }).preferredBrainTokenId).toBe('')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('辅助型号和连接共同保存，旧偏好或改回自动时不沿用失效的连接', () => {
  const home = mkdtempSync(join(tmpdir(), 'work-helper-'))
  try {
    const store = new AppStateStore(home)
    const selection = { helperModelId: 'claude-sonnet-4-6', helperTokenId: 'official' }
    store.updateSettings(selection)
    const restart = new AppStateStore(home)
    expect(restart.settings).toMatchObject(selection)
    expect(restart.updateSettings({ theme: 'light' })).toMatchObject(selection)
    expect(restart.updateSettings({ helperModelId: 'other' }).helperTokenId).toBe('')
    restart.updateSettings(selection)
    expect(restart.updateSettings({ helperModelId: '' }).helperTokenId).toBe('')
    expect(new AppStateStore(home).settings).toMatchObject({ helperModelId: '', helperTokenId: '' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
