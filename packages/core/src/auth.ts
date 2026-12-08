/**
 * 易拓 AI RFC 8628 设备授权客户端（严格遵守 YITUO_APP_AUTH_AGENT.md）
 *
 * 硬性守则：
 * - 固定域名 https://www.yituohub.si（测试沙箱可显式注入 loopback origin）
 * - device_code 仅留存在当前流程内存，绝不进入 UI、URL 或日志
 * - 严格按单流程、串行轮询、首次等待、连续第 3 次网络失败停止、HTTP 429 尊重 Retry-After、总超时与取消中止执行
 * - 领取成功后严格校验 api_key、base_url === `${origin}/v1`、app_id 与 user，并先安全保存再更新登录态
 */

export const YITUO_PROD_ORIGIN = 'https://www.yituohub.si'
const APP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,31}$/
const USER_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/

export interface YituoAuthConfig {
  appId: string
  appName: string
  inviteUrl?: string
  origin?: string
  group?: string
  requestTimeoutMs?: number
}

export interface YituoDeviceData {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
}

export interface YituoAuthUser {
  id: number
  username: string
  display_name: string
}

export interface YituoAuthGrant {
  apiKey: string
  baseUrl: string
  group: string
  appId: string
  user: YituoAuthUser
}

export interface YituoBrowserLinks {
  login: string
  register: string
}

export type DeviceAuthState =
  | { phase: 'idle' }
  | {
      phase: 'waiting'
      userCode: string
      links: YituoBrowserLinks
      expiresAt: number
    }
  | { phase: 'authenticated'; user: YituoAuthUser; group: string }
  | { phase: 'error'; code: string; message: string; retryAfterSeconds?: number }

export function validateAuthConfig(config: YituoAuthConfig): void {
  if (!APP_ID_PATTERN.test(config.appId)) {
    throw new Error('APP_ID 必须为 2–32 位小写字母、数字、点、下划线或连字符，且首字符为小写字母或数字')
  }
  const trimmedName = config.appName.trim()
  const runes = [...trimmedName]
  if (runes.length < 1 || runes.length > 40 || /[\p{Cc}\p{Cf}]/u.test(trimmedName)) {
    throw new Error('APP_NAME 需为 1–40 个非控制字符')
  }
}

/** 严格按 YITUO_APP_AUTH_AGENT.md 第 4.3 节构造携带顶层 aff 与单次编码 redirect 的登录/注册链接 */
export function buildYituoBrowserLinks(
  device: Pick<YituoDeviceData, 'user_code' | 'verification_uri_complete'>,
  inviteUrl = '',
  origin = YITUO_PROD_ORIGIN,
): YituoBrowserLinks {
  const expectedOrigin = new URL(origin).origin
  const consent = new URL(device.verification_uri_complete)
  if (
    consent.origin !== expectedOrigin ||
    consent.pathname !== '/app-authorize' ||
    consent.username ||
    consent.password ||
    consent.hash ||
    typeof device.user_code !== 'string' ||
    !USER_CODE_PATTERN.test(device.user_code) ||
    consent.searchParams.getAll('code').length !== 1 ||
    consent.searchParams.get('code') !== device.user_code
  ) {
    throw new Error('授权地址校验失败')
  }

  let aff = ''
  if (inviteUrl) {
    const invite = new URL(inviteUrl)
    if (
      invite.origin !== expectedOrigin ||
      invite.pathname !== '/sign-up' ||
      invite.username ||
      invite.password ||
      invite.hash ||
      invite.searchParams.getAll('aff').length !== 1 ||
      !invite.searchParams.get('aff')?.trim()
    ) {
      throw new Error('请使用易拓账号中复制的完整邀请链接')
    }
    aff = invite.searchParams.get('aff')!.trim()
  }

  const redirect = new URL('/app-authorize', expectedOrigin)
  redirect.searchParams.set('code', device.user_code)
  const redirectParam = redirect.pathname + redirect.search

  const login = new URL('/sign-in', expectedOrigin)
  const register = new URL('/sign-up', expectedOrigin)
  if (aff) {
    login.searchParams.set('aff', aff)
    register.searchParams.set('aff', aff)
  }
  login.searchParams.set('redirect', redirectParam)
  register.searchParams.set('redirect', redirectParam)

  return { login: login.href, register: register.href }
}

const POLL_ERROR_MESSAGES: Record<string, string> = {
  access_denied: '已拒绝授权或账号不可用',
  expired_token: '授权已过期，请重新登录',
  invalid_grant: '授权无效或已领取，请重新登录',
  token_limit: '账号令牌数量已达上限，请前往易拓官网删除不用令牌后重试',
  token_disabled: '此应用的令牌已被停用，请前往易拓官网检查',
  invalid_request: '授权请求参数异常',
  server_error: '服务端授权处理失败，请稍后重试',
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface DeviceAuthCallbacks {
  onState: (state: DeviceAuthState) => void
  onSaveGrant: (grant: YituoAuthGrant) => Promise<void>
  openExternal?: (url: string) => Promise<void>
  fetchImpl?: typeof fetch
  sleepImpl?: (ms: number, signal: AbortSignal) => Promise<void>
}

export class YituoDeviceAuthClient {
  private readonly config: Required<Pick<YituoAuthConfig, 'appId' | 'appName' | 'origin' | 'requestTimeoutMs'>> & {
    inviteUrl: string
    group: string
  }
  private readonly callbacks: DeviceAuthCallbacks
  private flowSeq = 0
  private activeController?: AbortController
  private activePromise?: Promise<void>
  private state: DeviceAuthState = { phase: 'idle' }

  constructor(config: YituoAuthConfig, callbacks: DeviceAuthCallbacks) {
    validateAuthConfig(config)
    this.config = {
      appId: config.appId,
      appName: config.appName.trim(),
      inviteUrl: config.inviteUrl?.trim() ?? '',
      origin: (config.origin ?? YITUO_PROD_ORIGIN).replace(/\/+$/, ''),
      group: config.group?.trim() ?? '',
      requestTimeoutMs: config.requestTimeoutMs ?? 15_000,
    }
    this.callbacks = callbacks
  }

  get snapshot(): DeviceAuthState {
    return this.state
  }

  private setState(next: DeviceAuthState): void {
    this.state = next
    this.callbacks.onState(next)
  }

  /** 取消当前授权流程并等待在途轮询安全退出 */
  async cancel(): Promise<void> {
    this.flowSeq++
    this.activeController?.abort()
    this.activeController = undefined
    if (this.activePromise) {
      try {
        await this.activePromise
      } catch {
        // ignore
      }
      this.activePromise = undefined
    }
    this.setState({ phase: 'idle' })
  }

  /** 启动单次设备流授权（entry 决定打开登录页还是注册页；仅调用一次 /device） */
  async start(entry: 'login' | 'register' = 'login'): Promise<{ userCode: string; links: YituoBrowserLinks }> {
    await this.cancel()
    const flowId = ++this.flowSeq
    const controller = new AbortController()
    this.activeController = controller

    const startedAt = Date.now()
    const device = await this.requestDevice(controller.signal)
    if (flowId !== this.flowSeq || controller.signal.aborted) {
      throw new Error('授权已取消')
    }

    const links = buildYituoBrowserLinks(device, this.config.inviteUrl, this.config.origin)
    const expiresInSec = Math.min(600, Math.max(1, Number(device.expires_in) || 600))
    const initialIntervalSec = Math.max(1, Number(device.interval) || 5)
    const deadline = startedAt + expiresInSec * 1000

    this.setState({
      phase: 'waiting',
      userCode: device.user_code,
      links,
      expiresAt: deadline,
    })

    if (this.callbacks.openExternal) {
      await this.callbacks.openExternal(entry === 'register' ? links.register : links.login)
    }

    // device_code 仅留存在此闭包的局部变量，绝不外泄
    let secretDeviceCode: string | null = device.device_code
    this.activePromise = this.pollLoop(flowId, () => secretDeviceCode, () => {
      secretDeviceCode = null
    }, initialIntervalSec, deadline, controller)

    return { userCode: device.user_code, links }
  }

  /** 等待期间切换打开登录或注册链接，不重新请求 /device */
  async openWaitingEntry(entry: 'login' | 'register'): Promise<void> {
    if (this.state.phase !== 'waiting' || !this.callbacks.openExternal) return
    await this.callbacks.openExternal(entry === 'register' ? this.state.links.register : this.state.links.login)
  }

  private async postJson<T>(path: string, body: unknown, outerSignal: AbortSignal): Promise<{ status: number; headers: Headers; json: T }> {
    const fetchImpl = this.callbacks.fetchImpl ?? fetch
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), this.config.requestTimeoutMs)
    const onOuterAbort = (): void => timeoutController.abort()
    outerSignal.addEventListener('abort', onOuterAbort, { once: true })

    try {
      const resp = await fetchImpl(`${this.config.origin}${path}`, {
        method: 'POST',
        redirect: 'error',
        signal: timeoutController.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      })
      const text = await resp.text()
      let json: T
      try {
        json = JSON.parse(text) as T
      } catch {
        throw Object.assign(new Error(`服务器返回非 JSON 响应（HTTP ${resp.status}）`), {
          nonRetryable: true,
          httpStatus: resp.status,
        })
      }
      return { status: resp.status, headers: resp.headers, json }
    } finally {
      clearTimeout(timer)
      outerSignal.removeEventListener('abort', onOuterAbort)
    }
  }

  private async requestDevice(signal: AbortSignal): Promise<YituoDeviceData> {
    const { status, headers, json } = await this.postJson<{
      success?: boolean
      message?: string
      data?: YituoDeviceData
    }>(
      '/api/app-auth/device',
      {
        app_id: this.config.appId,
        app_name: this.config.appName,
        group: this.config.group,
      },
      signal,
    )

    if (status === 429) {
      const retryAfter = Number(headers.get('retry-after') || 0) || undefined
      const err = Object.assign(new Error('请求过于频繁，请稍后手动重试'), {
        code: 'rate_limited',
        retryAfter,
      })
      this.setState({ phase: 'error', code: 'rate_limited', message: err.message, retryAfterSeconds: retryAfter })
      throw err
    }

    if (status < 200 || status >= 300 || !json?.success || !json.data) {
      const message = json?.message || `无法发起授权（HTTP ${status}）`
      this.setState({ phase: 'error', code: 'device_failed', message })
      throw new Error(message)
    }

    const d = json.data
    if (
      typeof d.device_code !== 'string' ||
      !d.device_code ||
      typeof d.user_code !== 'string' ||
      !USER_CODE_PATTERN.test(d.user_code) ||
      typeof d.verification_uri_complete !== 'string'
    ) {
      const message = '服务器返回的授权信息不完整'
      this.setState({ phase: 'error', code: 'invalid_device_payload', message })
      throw new Error(message)
    }
    return d
  }

  private async pollLoop(
    flowId: number,
    readSecret: () => string | null,
    wipeSecret: () => void,
    initialIntervalSec: number,
    deadline: number,
    controller: AbortController,
  ): Promise<void> {
    const sleep = this.callbacks.sleepImpl ?? sleepAbortable
    let intervalSec = initialIntervalSec
    let consecutiveNetFailures = 0

    try {
      while (flowId === this.flowSeq && !controller.signal.aborted) {
        const remainingMs = deadline - Date.now()
        if (remainingMs <= 0) {
          this.setState({ phase: 'error', code: 'expired_token', message: POLL_ERROR_MESSAGES.expired_token! })
          return
        }

        // 首次轮询也必须先等待 interval 秒
        const waitMs = Math.min(intervalSec * 1000, remainingMs)
        try {
          await sleep(waitMs, controller.signal)
        } catch {
          return
        }

        if (flowId !== this.flowSeq || controller.signal.aborted) return
        if (Date.now() >= deadline) {
          this.setState({ phase: 'error', code: 'expired_token', message: POLL_ERROR_MESSAGES.expired_token! })
          return
        }

        const deviceCode = readSecret()
        if (!deviceCode) return

        let res: {
          status: number
          headers: Headers
          json: {
            success?: boolean
            error?: string
            message?: string
            interval?: number
            data?: {
              api_key?: string
              base_url?: string
              group?: string
              app_id?: string
              user?: YituoAuthUser
            }
          }
        }

        try {
          res = await this.postJson('/api/app-auth/token', { device_code: deviceCode }, controller.signal)
        } catch (err) {
          if (flowId !== this.flowSeq || controller.signal.aborted) return
          const nonRetryable = Boolean((err as { nonRetryable?: boolean })?.nonRetryable)
          if (nonRetryable) {
            this.setState({
              phase: 'error',
              code: 'bad_response',
              message: err instanceof Error ? err.message : '服务器响应格式异常',
            })
            return
          }
          consecutiveNetFailures++
          // 规范：连续第 3 次网络失败即结束
          if (consecutiveNetFailures >= 3) {
            this.setState({
              phase: 'error',
              code: 'network_error',
              message: '连续 3 次网络连接失败，已停止等待，请检查网络后重试',
            })
            return
          }
          continue
        }

        if (flowId !== this.flowSeq || controller.signal.aborted) return

        if (res.status === 429) {
          const retryAfter = Number(res.headers.get('retry-after') || 0) || undefined
          this.setState({
            phase: 'error',
            code: 'rate_limited',
            message: retryAfter ? `请求过于频繁，请 ${retryAfter} 秒后手动重试` : '请求过于频繁，请稍后手动重试',
            retryAfterSeconds: retryAfter,
          })
          return
        }

        if (res.status < 200 || res.status >= 300) {
          this.setState({
            phase: 'error',
            code: `http_${res.status}`,
            message: res.json?.message || `授权服务返回异常状态（HTTP ${res.status}）`,
          })
          return
        }

        // 收到正常业务响应，重置网络失败计数
        consecutiveNetFailures = 0

        if (res.json.success) {
          const data = res.json.data
          const expectedBaseUrl = `${this.config.origin}/v1`
          if (
            !data ||
            typeof data.api_key !== 'string' ||
            !data.api_key.startsWith('sk-') ||
            data.base_url !== expectedBaseUrl ||
            data.app_id !== this.config.appId ||
            !data.user ||
            typeof data.user.id !== 'number' ||
            typeof data.user.username !== 'string'
          ) {
            this.setState({
              phase: 'error',
              code: 'invalid_grant_payload',
              message: '服务器返回的授权凭据校验失败，请重新登录',
            })
            return
          }

          wipeSecret()
          const grant: YituoAuthGrant = {
            apiKey: data.api_key,
            baseUrl: data.base_url,
            group: data.group || 'default',
            appId: data.app_id,
            user: data.user,
          }

          if (flowId !== this.flowSeq || controller.signal.aborted) return
          try {
            // 先安全保存凭据，成功后再更新为已登录状态
            await this.callbacks.onSaveGrant(grant)
          } catch (saveErr) {
            this.setState({
              phase: 'error',
              code: 'storage_failed',
              message: saveErr instanceof Error ? saveErr.message : '安全保存凭据失败，未完成登录',
            })
            return
          }

          if (flowId !== this.flowSeq || controller.signal.aborted) return
          this.setState({
            phase: 'authenticated',
            user: grant.user,
            group: grant.group,
          })
          return
        }

        const errCode = res.json.error || 'unknown_error'
        if (errCode === 'authorization_pending') {
          if (typeof res.json.interval === 'number' && res.json.interval > 0) {
            intervalSec = res.json.interval
          }
          continue
        }
        if (errCode === 'slow_down') {
          intervalSec = typeof res.json.interval === 'number' && res.json.interval > 0
            ? res.json.interval
            : Math.min(30, intervalSec + 5)
          continue
        }

        this.setState({
          phase: 'error',
          code: errCode,
          message: POLL_ERROR_MESSAGES[errCode] || res.json.message || '授权失败，请重新登录',
        })
        return
      }
    } finally {
      wipeSecret()
      if (this.activeController === controller) {
        this.activeController = undefined
      }
    }
  }
}
