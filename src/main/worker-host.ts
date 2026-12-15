/**
 * Electron 主进程侧 utilityProcess 宿主管理器
 * - 负责拉起与监控独立工作进程；
 * - 捕获异常退出后自动拉起新工作进程并重新灌入配置，主窗口 100% 不闪退；
 * - 对外提供强类型 RPC 与不可变事件回调。
 */

import { utilityProcess, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import type { GlobalMemoryItem } from '@yituo-work/core'
import type { PendingApprovalEnvelope, WorkerStreamEnvelope } from '../shared/types'

export interface WorkerHostCallbacks {
  onConfigured(data: { globalMemories: GlobalMemoryItem[]; memoryError?: string }): void
  onAgentEvent(envelope: WorkerStreamEnvelope): void
  onApprovalRequest(req: PendingApprovalEnvelope): void
  onGlobalMemoryChanged(items: GlobalMemoryItem[]): void
  onStatus(status: { state: 'ready' | 'restarting' | 'recovered'; message?: string }): void
}

export class AgentWorkerHost {
  private child?: UtilityProcess
  private readyPromise?: Promise<void>
  private lastConfigurePayload?: Record<string, unknown>
  private disposed = false
  private readonly pendingRpc = new Map<
    string,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >()

  constructor(
    private readonly workerEntryPath: string,
    private readonly callbacks: WorkerHostCallbacks,
  ) {}

  async start(configurePayload: Record<string, unknown>): Promise<void> {
    this.lastConfigurePayload = configurePayload
    await this.spawnInternal(false)
  }

  private async spawnInternal(isRestart: boolean): Promise<void> {
    if (this.disposed) return
    const child = utilityProcess.fork(this.workerEntryPath, [], {
      serviceName: 'yituo-work-agent',
      stdio: 'pipe',
    })
    this.child = child

    const started = new Promise<void>((resolve, reject) => {
      const onMsg = (raw: unknown): void => {
        const msg = raw as Record<string, unknown>
        if (msg?.type === 'ready') {
          child.off('message', onMsg)
          resolve()
        }
      }
      child.on('message', onMsg)
      child.once('exit', (code) => reject(new Error(`工作进程初始化失败（exit=${code}）`)))
    })

    child.on('message', (raw: unknown) => {
      const msg = raw as Record<string, unknown>
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'rpc-res' && typeof msg.reqId === 'string') {
        const slot = this.pendingRpc.get(msg.reqId)
        if (!slot) return
        this.pendingRpc.delete(msg.reqId)
        if (msg.ok) slot.resolve(msg.data)
        else slot.reject(new Error(String(msg.error ?? '工作进程调用失败')))
        return
      }

      if (msg.type === 'agent-event') {
        this.callbacks.onAgentEvent({
          threadId: String(msg.threadId),
          event: msg.event as WorkerStreamEnvelope['event'],
          diff: msg.diff as WorkerStreamEnvelope['diff'],
        })
        return
      }

      if (msg.type === 'approval-request') {
        this.callbacks.onApprovalRequest({
          threadId: String(msg.threadId),
          request: msg.request as PendingApprovalEnvelope['request'],
        })
        return
      }

      if (msg.type === 'global-memory-changed') {
        this.callbacks.onGlobalMemoryChanged(msg.items as GlobalMemoryItem[])
      }
    })

    child.on('exit', (code) => {
      if (this.child === child) this.child = undefined
      // 通知所有在途 RPC 失败
      for (const [id, slot] of this.pendingRpc) {
        this.pendingRpc.delete(id)
        slot.reject(new Error(`工作进程意外退出（code=${code}）`))
      }
      if (this.disposed) return
      this.callbacks.onStatus({
        state: 'restarting',
        message: '正在恢复会话…',
      })
      void this.spawnInternal(true).catch(() => undefined)
    })

    this.readyPromise = started.then(async () => {
      if (this.lastConfigurePayload) await this.sendRequest(child, 'configure', this.lastConfigurePayload)
    })
    await this.readyPromise
    this.callbacks.onStatus({
      state: isRestart ? 'recovered' : 'ready',
      message: isRestart ? '会话已恢复' : undefined,
    })
  }

  async call<T>(op: string, payload?: Record<string, unknown>): Promise<T> {
    if (this.disposed) throw new Error('工作进程已关闭')
    if (!this.child && this.lastConfigurePayload) {
      await this.spawnInternal(true)
    }
    if (this.readyPromise) {
      await this.readyPromise
    }
    const child = this.child
    if (!child) throw new Error('工作进程未就绪')

    return this.sendRequest(child, op, payload)
  }

  private sendRequest<T>(child: UtilityProcess, op: string, payload?: Record<string, unknown>): Promise<T> {
    const reqId = randomUUID()
    return new Promise<T>((resolve, reject) => {
      this.pendingRpc.set(reqId, {
        resolve: (v) => {
          if (op === 'configure') {
            this.lastConfigurePayload = payload
            this.callbacks.onConfigured(v as { globalMemories: GlobalMemoryItem[]; memoryError?: string })
          }
          resolve(v as T)
        },
        reject,
      })
      child.postMessage({ reqId, op, payload })
    })
  }

  dispose(): void {
    this.disposed = true
    if (this.child) {
      try {
        this.child.kill()
      } catch {
        // ignore
      }
      this.child = undefined
    }
  }
}
