/**
 * 易拓 RFC 8628 设备流登录页 + 开源 BYOK 自有密钥入口
 * - 默认优先系统浏览器 RFC 8628 免密授权，绝不暴露 device_code；
 * - 开源用户可点击展开 BYOK，使用 OpenAI / Anthropic / DeepSeek 或任意兼容网关密钥直接进入。
 */

import { useEffect, useState, type ReactNode } from 'react'
import { useWorkbenchStore } from '../stores/workbench'
import { BrandMark } from './BrandMark'

const BYOK_PRESETS = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic', baseUrl: 'https://api.anthropic.com' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
] as const

export function ConnectionWait({ children }: { children: ReactNode }) {
  const [waiting, setWaiting] = useState(false)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = window.yituoWork.onReadingConnections(reading => {
      if (reading) {
        timer ??= setTimeout(() => setWaiting(true), 1800)
      } else {
        clearTimeout(timer)
        timer = undefined
        setWaiting(false)
      }
    })
    return () => {
      clearTimeout(timer)
      unsubscribe()
    }
  }, [])
  if (!waiting) return children
  return (
    <div role="status" className="yw-fade-in flex flex-col items-center gap-1">
      <span className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>正在读取连接</span>
      <span className="text-[13px]" style={{ color: 'var(--text-secondary)' }}>如有系统授权提示，请先处理</span>
    </div>
  )
}

function ConnectionRecovery({ message }: { message: string }) {
  const applyBootstrap = useWorkbenchStore(s => s.applyBootstrap)
  const [pending, setPending] = useState(false)
  const [step, setStep] = useState<'initial' | 'retry' | 'confirm' | 'changed'>('initial')
  const confirming = step === 'confirm'
  const recover = async () => {
    if (pending) return
    setPending(true)
    try {
      const data = await (confirming ? window.yituoWork.backupConnections() : window.yituoWork.retryConnections())
      applyBootstrap(data)
      if (data.auth.phase === 'error') setStep('retry')
    } catch {
      setStep(confirming ? 'changed' : 'retry')
    } finally {
      setPending(false)
    }
  }
  const status = {
    initial: message,
    retry: '请检查系统钥匙串或恢复配置备份',
    confirm: '备份旧连接后，需重新登录',
    changed: '未完成备份，请重试读取',
  }
  return (
    <ConnectionWait>
      <div className="flex flex-col gap-4">
        <div role="alert" className="text-[13px]" style={{ color: 'var(--text-primary)' }}>
          {status[step]}
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={pending}
            onClick={() => void recover()}
            className="yw-transition yw-btn-primary h-10 flex-1 cursor-pointer rounded-[10px] text-[13.5px] font-medium"
          >
            {pending ? '处理中…' : confirming ? '确认备份' : '重试读取'}
          </button>
          {(step === 'retry' || confirming) && (
            <button
              type="button"
              disabled={pending}
              onClick={() => setStep(confirming ? 'retry' : 'confirm')}
              className="yw-transition yw-btn-secondary h-10 flex-1 cursor-pointer rounded-[10px] text-[13.5px] font-medium"
            >
              {confirming ? '取消' : '备份重连'}
            </button>
          )}
        </div>
      </div>
    </ConnectionWait>
  )
}

export function AuthGate() {
  const auth = useWorkbenchStore((s) => s.auth)
  const errorBanner = useWorkbenchStore((s) => s.errorBanner)
  const startAuth = useWorkbenchStore((s) => s.startAuth)
  const reopenAuth = useWorkbenchStore((s) => s.reopenAuth)
  const cancelAuth = useWorkbenchStore((s) => s.cancelAuth)
  const loginWithByok = useWorkbenchStore((s) => s.loginWithByok)

  const [byokOpen, setByokOpen] = useState(false)
  const [byokBaseUrl, setByokBaseUrl] = useState('https://api.openai.com/v1')
  const [byokKey, setByokKey] = useState('')
  const [byokLabel, setByokLabel] = useState('')
  const [byokBusy, setByokBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => window.yituoWork.onSavingConnections(setSaving), [])
  const [byokErr, setByokErr] = useState<string | null>(null)

  const submitByok = async (): Promise<void> => {
    setByokErr(null)
    setByokBusy(true)
    try {
      await loginWithByok({
        label: byokLabel.trim() || undefined,
        baseUrl: byokBaseUrl.trim(),
        apiKey: byokKey.trim(),
      })
    } catch (err) {
      setByokErr(err instanceof Error ? err.message : '连接失败')
    } finally {
      setByokBusy(false)
    }
  }

  return (
    <div
      className="flex h-full w-full flex-col items-center justify-center px-6"
      style={{ background: 'var(--bg-canvas)' }}
    >
      <div className="drag-region fixed inset-x-0 top-0 h-[44px]" />

      <div
        className="w-[388px] max-w-full rounded-[20px] p-8"
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <div className="mb-7 flex items-center gap-3">
          <div style={{ filter: 'drop-shadow(0 4px 12px rgba(25, 81, 189, 0.14))' }}>
            <BrandMark size={36} />
          </div>
          <h1
            className="m-0 text-[20px] font-medium tracking-[-0.02em]"
            style={{ color: 'var(--text-primary)' }}
          >
            易拓·Work
          </h1>
        </div>

        {saving ? (
          <div role="status" className="text-[13px]" style={{ color: 'var(--text-primary)' }}>
            正在保存连接，请查看系统授权提示
          </div>
        ) : auth.phase === 'error' && auth.code === 'storage_unreadable' ? (
          <ConnectionRecovery message={auth.message} />
        ) : auth.phase === 'waiting' ? (
          <div className="flex flex-col gap-4">
            <div
              className="rounded-[14px] px-4 py-5 text-center"
              style={{
                background: 'var(--bg-canvas)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <div className="mb-1.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                网页核对码
              </div>
              <div
                data-testid="auth-user-code"
                className="font-mono text-[26px] font-medium tracking-[0.16em]"
                style={{ color: 'var(--text-primary)' }}
              >
                {auth.userCode}
              </div>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void reopenAuth('login')}
                className="yw-transition yw-btn-primary h-9 flex-1 cursor-pointer rounded-[10px] px-3 text-[13px] font-medium"
              >
                打开登录页
              </button>
              <button
                type="button"
                onClick={() => void reopenAuth('register')}
                className="yw-transition yw-btn-secondary h-9 flex-1 cursor-pointer rounded-[10px] px-3 text-[13px] font-normal"
              >
                打开注册页
              </button>
            </div>

            <button
              type="button"
              onClick={() => void cancelAuth()}
              className="yw-transition yw-ghost-muted h-8 cursor-pointer rounded-[8px] text-[12.5px]"
            >
              取消登录
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {(auth.phase === 'error' || errorBanner || byokErr) && (
              <div
                data-testid="auth-error"
                className="mb-1 rounded-[10px] px-3.5 py-2.5 text-[12.5px]"
                style={{
                  background: 'var(--status-err-bg)',
                  color: 'var(--status-err-fg)',
                }}
              >
                {byokErr ?? (auth.phase === 'error' ? auth.message : errorBanner)}
              </div>
            )}

            <button
              type="button"
              data-testid="btn-login-yituo"
              onClick={() => void startAuth('login')}
              className="yw-transition yw-btn-primary h-10 w-full cursor-pointer rounded-[10px] px-4 text-[13.5px] font-medium"
            >
              使用易拓账号登录
            </button>

            <button
              type="button"
              data-testid="btn-register-yituo"
              onClick={() => void startAuth('register')}
              className="yw-transition yw-btn-secondary h-10 w-full cursor-pointer rounded-[10px] px-4 text-[13.5px] font-normal"
            >
              注册易拓账号
            </button>

            <div className="pt-2">
              <button
                type="button"
                data-testid="btn-toggle-byok"
                onClick={() => {
                  setByokErr(null)
                  setByokOpen((v) => !v)
                }}
                className="yw-transition yw-ghost-muted w-full cursor-pointer rounded-[8px] py-1.5 text-[12px]"
              >
                {byokOpen ? '收起自有 API 密钥' : '使用自有 API 密钥（BYOK）'}
              </button>

              {byokOpen && (
                <div
                  data-testid="byok-form"
                  className="yw-popover-enter mt-2 flex flex-col gap-2 rounded-[12px] p-3"
                  style={{
                    background: 'var(--bg-canvas)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div className="flex flex-wrap gap-1">
                    {BYOK_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          setByokBaseUrl(preset.baseUrl)
                          if (!byokLabel) setByokLabel(preset.label)
                        }}
                        className="yw-transition yw-ghost rounded-[6px] px-2 py-0.5 text-[11px]"
                        style={{
                          background: byokBaseUrl === preset.baseUrl ? 'var(--bg-active)' : undefined,
                          color: byokBaseUrl === preset.baseUrl ? 'var(--text-primary)' : 'var(--text-muted)',
                        }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>

                  <input
                    type="text"
                    data-testid="input-byok-baseurl"
                    value={byokBaseUrl}
                    onChange={(e) => setByokBaseUrl(e.target.value)}
                    placeholder="Base URL（如 https://api.openai.com/v1）"
                    className="yw-transition yw-input rounded-[8px] px-2.5 py-1.5 font-mono text-[12px] outline-none"
                  />
                  <input
                    type="password"
                    data-testid="input-byok-key"
                    value={byokKey}
                    onChange={(e) => setByokKey(e.target.value)}
                    placeholder="API Key（sk-...）"
                    className="yw-transition yw-input rounded-[8px] px-2.5 py-1.5 font-mono text-[12px] outline-none"
                  />
                  <input
                    type="text"
                    data-testid="input-byok-label"
                    value={byokLabel}
                    onChange={(e) => setByokLabel(e.target.value)}
                    placeholder="名称（可选，如 OpenAI 个人）"
                    className="yw-transition yw-input rounded-[8px] px-2.5 py-1.5 text-[12px] outline-none"
                  />
                  <button
                    type="button"
                    data-testid="btn-submit-byok"
                    disabled={byokBusy || !byokBaseUrl.trim() || !byokKey.trim()}
                    onClick={() => void submitByok()}
                    className="yw-transition yw-btn-primary mt-0.5 h-8 w-full cursor-pointer rounded-[8px] text-[12.5px] font-medium disabled:opacity-45"
                  >
                    {byokBusy ? '验证连接中…' : '连接并进入'}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
