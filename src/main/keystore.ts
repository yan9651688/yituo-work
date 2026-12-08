/**
 * 基于 Electron safeStorage 的系统安全存储（复用 yituo-helper 已验证方案）
 * - 目录权限 0700，密文文件权限 0600，原子 renameSync 落盘；
 * - 密钥密文永不写入日志、普通配置或会话 JSONL；
 * - 正式版本强制要求系统钥匙串/凭据服务可用，不可用时拒绝保存。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SecretCipher {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

export class KeyStore {
  private readonly file: string
  private values: Record<string, string> = {}
  unreadable = false

  constructor(
    root: string,
    private readonly cipher: SecretCipher,
  ) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    this.file = join(root, 'secrets.json')
    if (!existsSync(this.file)) return

    let encrypted: Record<string, string>
    try {
      encrypted = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string>
    } catch {
      this.unreadable = true
      return
    }
    for (const [key, value] of Object.entries(encrypted)) {
      try {
        this.values[key] = this.cipher.decryptString(Buffer.from(value, 'base64'))
      } catch {
        this.unreadable = true
      }
    }
  }

  assertAvailable(): void {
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
    this.assertAvailable()
    Object.assign(this.values, entries)
    this.save()
  }

  setJson(key: string, value: unknown): void {
    this.setEntries({ [key]: JSON.stringify(value) })
  }

  delete(key: string): void {
    delete this.values[key]
    if (Object.keys(this.values).length === 0) {
      if (existsSync(this.file)) unlinkSync(this.file)
      return
    }
    this.save()
  }

  clearAll(): void {
    this.values = {}
    if (existsSync(this.file)) unlinkSync(this.file)
  }

  private save(): void {
    this.assertAvailable()
    const encrypted = Object.fromEntries(
      Object.entries(this.values).map(([k, v]) => [k, this.cipher.encryptString(v).toString('base64')]),
    )
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(encrypted, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (trimmed.length <= 10) return 'sk-••••'
  return `${trimmed.slice(0, 7)}••••${trimmed.slice(-4)}`
}
