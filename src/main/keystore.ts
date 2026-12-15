/**
 * 基于 Electron safeStorage 的系统安全存储（复用 yituo-helper 已验证方案）
 * - 目录权限 0700，密文文件权限 0600，原子 renameSync 落盘；
 * - 密钥密文永不写入日志、普通配置或会话 JSONL；
 * - 正式版本强制要求系统钥匙串/凭据服务可用，不可用时拒绝保存。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface SecretCipher {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

export const CONNECTION_READ_ERROR = '连接未读出，原配置已保留'

export class KeyStore {
  private readonly file: string
  private readonly failedContents?: Buffer
  private values: Record<string, string> = {}
  readonly unreadable: boolean = false

  constructor(
    root: string,
    private readonly cipher: SecretCipher,
  ) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    this.file = join(root, 'secrets.json')
    if (!existsSync(this.file)) return

    let data: Buffer | undefined
    try {
      data = readFileSync(this.file)
      const encrypted: unknown = JSON.parse(data.toString('utf8'))
      if (!encrypted || typeof encrypted !== 'object' || Array.isArray(encrypted)) throw new Error(CONNECTION_READ_ERROR)
      this.values = Object.fromEntries(Object.entries(encrypted).map(([key, value]) => {
        if (typeof value !== 'string') throw new Error(CONNECTION_READ_ERROR)
        return [key, this.cipher.decryptString(Buffer.from(value, 'base64'))]
      }))
    } catch {
      this.failedContents = data
      this.unreadable = true
    }
  }

  backupUnreadable(): void {
    if (!this.unreadable || !this.failedContents || !readFileSync(this.file).equals(this.failedContents)) {
      throw new Error('原配置已变化，请重试读取')
    }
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
  }

  assertAvailable(): void {
    this.assertReadable()
    if (!this.cipher.isEncryptionAvailable()) {
      throw new Error('系统安全存储不可用，未保存密钥。请检查系统钥匙串后重试')
    }
  }

  get(key: string): string | undefined {
    return this.values[key]
  }

  getJson<T>(key: string): T | undefined {
    const raw = this.values[key]
    if (!raw) return undefined
    try {
      return JSON.parse(raw) as T
    } catch {
      return undefined
    }
  }

  setEntries(entries: Record<string, string>): void {
    this.save({ ...this.values, ...entries })
  }

  setJson(key: string, value: unknown): void {
    this.setEntries({ [key]: JSON.stringify(value) })
  }

  delete(...keys: string[]): void {
    this.assertReadable()
    const next = { ...this.values }
    for (const key of keys) delete next[key]
    if (!Object.keys(next).length) return this.clearAll()
    this.save(next)
  }

  clearAll(): void {
    this.assertReadable()
    if (existsSync(this.file)) unlinkSync(this.file)
    this.values = {}
  }

  private save(next: Record<string, string>): void {
    this.assertAvailable()
    const encrypted = Object.fromEntries(
      Object.entries(next).map(([k, v]) => [k, this.cipher.encryptString(v).toString('base64')]),
    )
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(encrypted, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
    this.values = next
  }
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (trimmed.length <= 10) return 'sk-••••'
  return `${trimmed.slice(0, 7)}••••${trimmed.slice(-4)}`
}
