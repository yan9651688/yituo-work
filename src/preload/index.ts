import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { WorkDesktopApi } from '../shared/types'

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args) as Promise<T>

const subscribe = <T>(channel: string, listener: (value: T) => void): (() => void) => {
  const handler = (_event: Electron.IpcRendererEvent, value: T): void => listener(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: WorkDesktopApi = {
  bootstrap: () => invoke('app:bootstrap'),
  retryConnections: () => invoke('auth:retry-storage'),
  backupConnections: () => invoke('auth:backup-storage'),
  startAuth: (entry) => invoke('auth:start', entry),
  reopenAuth: (entry) => invoke('auth:reopen', entry),
  cancelAuth: () => invoke('auth:cancel'),
  loginWithByok: (input) => invoke('auth:login-byok', input),
  logout: () => invoke('auth:logout'),

  addManualToken: (input) => invoke('tokens:add-manual', input),
  removeManualToken: (tokenId) => invoke('tokens:remove-manual', tokenId),
  refreshModels: () => invoke('models:refresh'),

  addProject: (dirPath) => invoke('projects:add', dirPath),
  createThread: (projectId, title) => invoke('threads:create', projectId, title),
  selectThread: (threadId) => invoke('threads:select', threadId),
  getThread: (threadId) => invoke('threads:get', threadId),
  setThreadArchived: (id, archived) => invoke('threads:archive', id, archived),
  deleteThread: (threadId) => invoke('threads:delete', threadId),

  sendPrompt: (input) => invoke('agent:send', input),
  continueThread: (input) => invoke('agent:continue', input),
  abortThread: (threadId) => invoke('agent:abort', threadId),
  switchModel: (input) => invoke('agent:switch-model', input),
  compactThread: (threadId) => invoke('agent:compact', threadId),
  abortCompact: (threadId) => invoke('agent:abort-compact', threadId),
  listSkills: (threadId) => invoke('skills:list', threadId),
  estimateTurnCost: (input) => invoke('agent:estimate-cost', input),
  resolveApproval: (threadId, toolCallId, decision) =>
    invoke('agent:resolve-approval', threadId, toolCallId, decision),

  updateWorkingMemory: (threadId, memory) => invoke('memory:update-working', threadId, memory),
  addGlobalMemory: (input) => invoke('memory:add-global', input),
  updateGlobalMemory: (id, content) => invoke('memory:update-global', id, content),
  approveGlobalMemory: (id) => invoke('memory:approve-global', id),
  deleteGlobalMemory: (id) => invoke('memory:delete-global', id),
  restoreGlobalMemory: (id) => invoke('memory:restore-global', id),
  updateSettings: (partial) => invoke('settings:update', partial),

  listPets: () => invoke('pets:list'),
  pickAvatar: () => invoke('account:pick-avatar'),
  clearAvatar: () => invoke('account:clear-avatar'),
  importPet: () => invoke('pets:import'),

  pickAttachments: (threadId) => invoke('attachments:pick', threadId),
  ingestAttachmentPaths: (threadId, paths) => invoke('attachments:ingest-paths', threadId, paths),
  ingestAttachmentBuffer: (threadId, input) => invoke('attachments:ingest-buffer', threadId, input),
  getPathForFile: (file) => webUtils.getPathForFile(file),

  debugCrashWorker: () => invoke('debug:crash-worker'),

  onAuthChanged: (listener) => subscribe('auth:changed', listener),
  onReadingConnections: (listener) => subscribe('auth:reading-storage', listener),
  onSavingConnections: (listener) => subscribe('auth:saving-storage', listener),
  onWorkerEvent: (listener) => subscribe('worker:event', listener),
  onWorkerStatus: (listener) => subscribe('worker:status', listener),
  onApprovalRequest: (listener) => subscribe('worker:approval', listener),
  onGlobalMemoryChanged: (listener) => subscribe('memory:global-changed', listener),
}

contextBridge.exposeInMainWorld('yituoWork', api)
