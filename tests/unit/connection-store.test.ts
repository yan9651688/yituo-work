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
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: value => Buffer.from(value.split('').reverse().join('')),
    decryptString: value => value.toString().split('').reverse().join(''),
  }
  return { root, file: join(root, 'secrets.json'), cipher }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('空配置不访问系统加密服务，首次保存时检查可用性', () => {
  const { root, cipher } = fixture()
  const store = new KeyStore(root, cipher)
  expect(cipher.isEncryptionAvailable).not.toHaveBeenCalled()
  store.setEntries({ first: 'sample' })
  expect(cipher.isEncryptionAvailable).toHaveBeenCalled()
  expect(new KeyStore(root, cipher).get('first')).toBe('sample')
})

it('无法解开一项时不混用不完整的连接，也不覆盖旧配置', () => {
  const { root, file, cipher } = fixture()
  new KeyStore(root, cipher).setEntries({ first: 'one', second: 'two' })
  const before = readFileSync(file)
  const store = new KeyStore(root, {
    ...cipher,
    decryptString: data => {
      if (cipher.decryptString(data) === 'two') throw Error('unavailable')
      return cipher.decryptString(data)
    },
  })
  expect(store.unreadable).toBe(true)
  expect(store.get('first')).toBeUndefined()
  expect(() => store.setEntries({ other: 'three' })).toThrow('连接')
  expect(() => store.delete('first')).toThrow('连接')
  expect(readFileSync(file)).toEqual(before)
  expect(new KeyStore(root, cipher).get('second')).toBe('two')
})

it.each(['null', '[]', '{', '{"entry":null}'])('无法读取的存档保留原文 %s', text => {
  const { root, file, cipher } = fixture()
  writeFileSync(file, text)
  const store = new KeyStore(root, cipher)
  expect(store.unreadable).toBe(true)
  expect(() => store.setJson('new', {})).toThrow('连接')
  expect(readFileSync(file, 'utf8')).toBe(text)
})

it('保存和移除遇到加密失败，进程内与重启后的选择一致', () => {
  const { root, file, cipher } = fixture()
  const store = new KeyStore(root, cipher)
  store.setEntries({ first: 'old', second: 'existing' })
  const before = readFileSync(file)
  const fail = () => { throw Error('不可用') }
  const locked = new KeyStore(root, { ...cipher, encryptString: fail })
  expect(() => locked.setEntries({ first: 'next' })).toThrow()
  expect(locked.get('first')).toBe('old')
  expect(() => locked.delete('first')).toThrow()
  expect(locked.get('first')).toBe('old')
  expect(readFileSync(file)).toEqual(before)
  expect(new KeyStore(root, cipher).get('first')).toBe('old')
  store.delete('first')
  expect(new KeyStore(root, cipher).get('first')).toBeUndefined()
  expect(store.get('second')).toBe('existing')
})

it('仅备份无法读出的旧配置，后续保存不改变备份字节', () => {
  const { root, file, cipher } = fixture()
  new KeyStore(root, cipher).setEntries({ original: 'sample' })
  const before = readFileSync(file)
  const locked = new KeyStore(root, { ...cipher, decryptString() { throw Error('unavailable') } })
  expect(locked.unreadable).toBe(true)
  locked.backupUnreadable()
  expect(existsSync(file)).toBe(false)
  const paths = readdirSync(root)
  expect(paths).toHaveLength(1)
  const backup = join(root, paths[0]!, 'secrets.json')
  const fresh = new KeyStore(root, cipher)
  fresh.setEntries({ original: 'next' })
  expect(() => fresh.backupUnreadable()).toThrow()
  expect(() => locked.backupUnreadable()).toThrow()
  expect(readFileSync(backup)).toEqual(before)
  expect(new KeyStore(root, cipher).get('original')).toBe('next')
})

it('用户已在外部修复时，备份操作不移动修复后的配置', () => {
  const { root, file, cipher } = fixture()
  writeFileSync(file, '{')
  const store = new KeyStore(root, cipher)
  writeFileSync(file, '{}')
  expect(() => store.backupUnreadable()).toThrow('重试')
  expect(readFileSync(file, 'utf8')).toBe('{}')
  expect(readdirSync(root)).toEqual(['secrets.json'])
})
