/**
 * 基于 Electron safeStorage 的系统安全存储（复用 yituo-helper 已验证方案）
 * - 目录权限 0700，密文文件权限 0600，原子 renameSync 落盘；
 * - 密钥密文永不写入日志、普通配置或会话 JSONL；
 * - 正式版本强制要求系统钥匙串/凭据服务可用，不可用时拒绝保存。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface SecretCipher {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(value: string): Promise<Buffer>
  decryptStringAsync(value: Buffer): Promise<{ result: string }>
}

export const CONNECTION_READ_ERROR = '连接未读出，原配置已保留'

export class KeyStore {
  private saving = false

  private constructor(
    private readonly file: string,
    private readonly cipher: SecretCipher,
    private contents?: Buffer,
    private values: Record<string, string> | null = {},
  ) {}

  get unreadable(): boolean {
    return this.values === null
  }

  static async open(root: string, cipher: SecretCipher): Promise<KeyStore> {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const file = join(root, 'secrets.json')
    if (!existsSync(file)) return new KeyStore(file, cipher)

    let data: Buffer | undefined
    try {
      data = readFileSync(file)
      const encrypted: unknown = JSON.parse(data.toString('utf8'))
      if (!encrypted || typeof encrypted !== 'object' || Array.isArray(encrypted)) throw new Error(CONNECTION_READ_ERROR)
      const entries = Object.entries(encrypted)
      if (entries.some(([, value]) => typeof value !== 'string')) throw new Error(CONNECTION_READ_ERROR)
      const values: Record<string, string> = Object.create(null)
      for (const [key, value] of entries) {
        values[key] = (await cipher.decryptStringAsync(Buffer.from(value, 'base64'))).result
      }
      const store = new KeyStore(file, cipher, data, values)
      store.assertUnchanged()
      return store
    } catch {
      return new KeyStore(file, cipher, data, null)
    }
  }

  private assertUnchanged(): void {
    const current = existsSync(this.file) ? readFileSync(this.file) : undefined
    if (current ? this.contents?.equals(current) : !this.contents) return
    this.values = null
    this.contents = undefined
    throw new Error('原配置已变化，请重试读取')
  }

  backupUnreadable(): void {
    if (!this.unreadable || !this.contents) throw new Error('请重试读取')
    this.assertUnchanged()
    const target = mkdtempSync(join(dirname(this.file), 'connection-backup-'))
    try {
      renameSync(this.file, join(target, 'secrets.json'))
    } catch {
      rmdirSync(target)
      throw new Error('备份失败，原配置已保留')
    }
  }

  assertReadable(): void {
    if (this.unreadable) throw new Error(CONNECTION_READ_ERROR)
    if (this.saving) throw new Error('正在保存连接，请稍后重试')
  }

  get(key: string): string | undefined {
    return this.values?.[key]
  }

  getJson<T>(key: string): T | undefined {
    const raw = this.get(key)
    if (!raw) return undefined
    try {
      return JSON.parse(raw) as T
    } catch {
      return undefined
    }
  }

  setEntries(entries: Record<string, string>): Promise<void> {
    return this.save({ ...this.values, ...entries })
  }

  setJson(key: string, value: unknown): Promise<void> {
    return this.setEntries({ [key]: JSON.stringify(value) })
  }

  delete(...keys: string[]): Promise<void> {
    const next = { ...this.values }
    for (const key of keys) delete next[key]
    return this.save(next)
  }

  private async save(next: Record<string, string>): Promise<void> {
    this.assertReadable()
    this.saving = true
    try {
      const entries = Object.entries(next)
      if (!entries.length) {
        this.assertUnchanged()
        if (this.contents) unlinkSync(this.file)
        this.contents = undefined
      } else {
        if (!await this.cipher.isAsyncEncryptionAvailable()) {
          throw new Error('系统安全存储不可用，未保存密钥。请检查系统钥匙串后重试')
        }
        const encrypted: Record<string, string> = Object.create(null)
        for (const [key, value] of entries) {
          encrypted[key] = (await this.cipher.encryptStringAsync(value)).toString('base64')
        }
        this.assertUnchanged()
        const contents = Buffer.from(JSON.stringify(encrypted, null, 2) + '\n')
        const tmp = this.file + '.tmp'
        writeFileSync(tmp, contents, { mode: 0o600 })
        renameSync(tmp, this.file)
        this.contents = contents
      }
      this.values = next
    } finally {
      this.saving = false
    }
  }
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (trimmed.length <= 10) return 'sk-••••'
  return `${trimmed.slice(0, 7)}••••${trimmed.slice(-4)}`
}
