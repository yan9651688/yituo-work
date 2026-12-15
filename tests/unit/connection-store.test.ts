import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { KeyStore, type SecretCipher } from '../../src/main/keystore'

const dirs: string[] = []

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'work-store-'))
  dirs.push(root)
  const cipher: SecretCipher = {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: async value => Buffer.from(value.split('').reverse().join('')),
    decryptStringAsync: async value => ({ result: value.toString().split('').reverse().join('') }),
  }
  return { root, file: join(root, 'secrets.json'), cipher }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('空配置不访问系统加密服务，首次保存时检查可用性', async () => {
  const { root, cipher } = fixture()
  const store = await KeyStore.open(root, cipher)
  expect(cipher.isAsyncEncryptionAvailable).not.toHaveBeenCalled()
  await store.setEntries({ first: 'sample' })
  expect(cipher.isAsyncEncryptionAvailable).toHaveBeenCalled()
  expect((await KeyStore.open(root, cipher)).get('first')).toBe('sample')
})

it('无法解开一项时不混用不完整的连接，也不覆盖旧配置', async () => {
  const { root, file, cipher } = fixture()
  await (await KeyStore.open(root, cipher)).setEntries({ first: 'one', second: 'two' })
  const before = readFileSync(file)
  const store = await KeyStore.open(root, {
    ...cipher,
    decryptStringAsync: async data => {
      if ((await cipher.decryptStringAsync(data)).result === 'two') throw Error('unavailable')
      return cipher.decryptStringAsync(data)
    },
  })
  expect(store.unreadable).toBe(true)
  expect(store.get('first')).toBeUndefined()
  await expect(store.setEntries({ other: 'three' })).rejects.toThrow('连接')
  await expect(store.delete('first')).rejects.toThrow('连接')
  expect(readFileSync(file)).toEqual(before)
  expect((await KeyStore.open(root, cipher)).get('second')).toBe('two')
})

it.each(['null', '[]', '{', '{"entry":null}'])('无法读取的存档保留原文 %s', async text => {
  const { root, file, cipher } = fixture()
  writeFileSync(file, text)
  const store = await KeyStore.open(root, cipher)
  expect(store.unreadable).toBe(true)
  await expect(store.setJson('new', {})).rejects.toThrow('连接')
  expect(readFileSync(file, 'utf8')).toBe(text)
})

it('保存和移除遇到加密失败，进程内与重启后的选择一致', async () => {
  const { root, file, cipher } = fixture()
  const store = await KeyStore.open(root, cipher)
  await store.setEntries({ first: 'old', second: 'existing' })
  const before = readFileSync(file)
  const fail = () => { throw Error('不可用') }
  const locked = await KeyStore.open(root, { ...cipher, encryptStringAsync: fail })
  await expect(locked.setEntries({ first: 'next' })).rejects.toThrow()
  expect(locked.get('first')).toBe('old')
  await expect(locked.delete('first')).rejects.toThrow()
  expect(locked.get('first')).toBe('old')
  expect(readFileSync(file)).toEqual(before)
  expect((await KeyStore.open(root, cipher)).get('first')).toBe('old')
  await store.delete('first')
  expect((await KeyStore.open(root, cipher)).get('first')).toBeUndefined()
  expect(store.get('second')).toBe('existing')
})

it('仅备份无法读出的旧配置，后续保存不改变备份字节', async () => {
  const { root, file, cipher } = fixture()
  await (await KeyStore.open(root, cipher)).setEntries({ original: 'sample' })
  const before = readFileSync(file)
  const locked = await KeyStore.open(root, { ...cipher, decryptStringAsync() { throw Error('unavailable') } })
  expect(locked.unreadable).toBe(true)
  locked.backupUnreadable()
  expect(existsSync(file)).toBe(false)
  const paths = readdirSync(root)
  expect(paths).toHaveLength(1)
  const backup = join(root, paths[0]!, 'secrets.json')
  const fresh = await KeyStore.open(root, cipher)
  await fresh.setEntries({ original: 'next' })
  expect(() => fresh.backupUnreadable()).toThrow()
  expect(() => locked.backupUnreadable()).toThrow()
  expect(readFileSync(backup)).toEqual(before)
  expect((await KeyStore.open(root, cipher)).get('original')).toBe('next')
})

it('用户已在外部修复时，备份操作不移动修复后的配置', async () => {
  const { root, file, cipher } = fixture()
  writeFileSync(file, '{')
  const store = await KeyStore.open(root, cipher)
  writeFileSync(file, '{}')
  expect(() => store.backupUnreadable()).toThrow('重试')
  expect(readFileSync(file, 'utf8')).toBe('{}')
  expect(readdirSync(root)).toEqual(['secrets.json'])
})

it('系统授权期间替换了原文件时，丢弃过期结果，重试可读回新内容', async () => {
  const { root, file, cipher } = fixture()
  const writer = await KeyStore.open(root, cipher)
  await writer.setEntries({ original: 'before' })
  let resume!: () => void
  const waiting = new Promise<void>(resolve => { resume = resolve })
  const read = KeyStore.open(root, {
    ...cipher,
    decryptStringAsync: async data => {
      await waiting
      return cipher.decryptStringAsync(data)
    },
  })
  await writer.setEntries({ original: 'after' })
  const after = readFileSync(file)
  resume()
  const stale = await read
  expect(stale.unreadable).toBe(true)
  expect(stale.get('original')).toBeUndefined()
  expect(() => stale.backupUnreadable()).toThrow('已变化')
  await expect(stale.delete('original')).rejects.toThrow('未读出')
  expect(readFileSync(file)).toEqual(after)
  expect((await KeyStore.open(root, cipher)).get('original')).toBe('after')
})

it('保存未结束时拒绝重复写入与删除，待成功后再更新选择', async () => {
  const { root, file, cipher } = fixture()
  const store = await KeyStore.open(root, cipher)
  await store.setEntries({ original: 'first' })
  let resume!: () => void
  const waiting = new Promise<void>(resolve => { resume = resolve })
  const check = vi.mocked(cipher.isAsyncEncryptionAvailable)
  check.mockImplementationOnce(async () => { await waiting; return true })
  const pending = store.setEntries({ original: 'next' })
  await expect(store.setEntries({ original: 'conflict' })).rejects.toThrow('正在保存')
  await expect(store.delete('original')).rejects.toThrow('正在保存')
  expect(store.get('original')).toBe('first')
  expect((await KeyStore.open(root, cipher)).get('original')).toBe('first')
  resume()
  await pending
  expect(store.get('original')).toBe('next')
  expect((await KeyStore.open(root, cipher)).get('original')).toBe('next')
  await store.delete('original')
  expect(existsSync(file)).toBe(false)
})

it('系统加密不可用或文件刚恢复时不写入，失败后仍可重试', async () => {
  const { root, file, cipher } = fixture()
  const store = await KeyStore.open(root, cipher)
  vi.mocked(cipher.isAsyncEncryptionAvailable).mockResolvedValueOnce(false)
  await expect(store.setEntries({ test: 'one' })).rejects.toThrow('不可用')
  expect(existsSync(file)).toBe(false)
  await store.setEntries({ test: 'two' })
  const pending = store.setEntries({ test: 'three' })
  writeFileSync(file, '{}')
  await expect(pending).rejects.toThrow('已变化')
  await expect(store.delete('test')).rejects.toThrow('未读出')
  expect(readFileSync(file, 'utf8')).toBe('{}')
  expect(store.unreadable).toBe(true)
  expect(store.get('test')).toBeUndefined()
  expect(() => store.backupUnreadable()).toThrow('重试')
  const reloaded = await KeyStore.open(root, cipher)
  await reloaded.setEntries({ test: 'four' })
  expect(reloaded.get('test')).toBe('four')
})

it('配置中有无效字段时不请求系统解密', async () => {
  const { root, file, cipher } = fixture()
  writeFileSync(file, '{"first":"b2s=","invalid":42}')
  const decrypt = vi.spyOn(cipher, 'decryptStringAsync')
  expect((await KeyStore.open(root, cipher)).unreadable).toBe(true)
  expect(decrypt).not.toHaveBeenCalled()
})

it('保存前已恢复配置时不再请求系统加密', async () => {
  const { root, file, cipher } = fixture()
  const store = await KeyStore.open(root, cipher)
  writeFileSync(file, '{}')
  await expect(store.setEntries({ test: 'stale' })).rejects.toThrow('已变化')
  expect(cipher.isAsyncEncryptionAvailable).not.toHaveBeenCalled()
  expect(store.unreadable).toBe(true)
  expect(readFileSync(file, 'utf8')).toBe('{}')
})
