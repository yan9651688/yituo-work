/**
 * 易拓·Work 主进程插件与 Skill 目录服务
 *
 * - 自动定位外置插件目录（打包后 process.resourcesPath/plugins，开发态兼容源码 resources/plugins）
 * - 叠加加载用户目录（~/.yituo-work/skills）与当前工作区目录（<cwd>/.yituo/skills）
 * - 结合 settings.disabledSkillIds 输出轻量 SkillDescriptor 列表或按需解析完整 SkillEntry
 */

import { app } from 'electron'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  loadSkillCatalog,
  toSkillDescriptor,
  type SkillDescriptor,
  type SkillEntry,
} from '@yituo-work/core'

export interface SkillCatalogServiceOptions {
  builtinPluginsDir?: string
  userSkillsDir?: string
}

export class SkillCatalogService {
  private readonly builtinPluginsDir: string
  private readonly userSkillsDir: string

  constructor(options?: SkillCatalogServiceOptions) {
    this.builtinPluginsDir = options?.builtinPluginsDir ?? this.resolveBuiltinPluginsDir()
    this.userSkillsDir = options?.userSkillsDir ?? join(homedir(), '.yituo-work', 'skills')
  }

  private resolveBuiltinPluginsDir(): string {
    const candidates: string[] = []
    if (process.resourcesPath) {
      candidates.push(join(process.resourcesPath, 'plugins'))
    }
    try {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'plugins'))
      candidates.push(resolve(appPath, '..', 'resources', 'plugins'))
    } catch {
      // 单元测试或非 Electron 环境下忽略
    }
    candidates.push(resolve(__dirname, '../../resources/plugins'))
    candidates.push(resolve(process.cwd(), 'resources/plugins'))

    for (const dir of candidates) {
      if (existsSync(dir)) return dir
    }
    return candidates[0] ?? resolve(process.cwd(), 'resources/plugins')
  }

  private loadEntries(cwd?: string, disabledIds?: readonly string[]): SkillEntry[] {
    const workspaceSkillsDir = cwd ? join(cwd, '.yituo', 'skills') : undefined
    return loadSkillCatalog({
      builtinPluginsDir: this.builtinPluginsDir,
      userSkillsDir: this.userSkillsDir,
      workspaceSkillsDir,
      disabledIds,
    })
  }

  listSkills(cwd?: string, disabledIds?: readonly string[]): SkillDescriptor[] {
    return this.loadEntries(cwd, disabledIds).map(toSkillDescriptor)
  }

  resolveEntriesByIds(
    ids: readonly string[],
    cwd?: string,
    disabledIds?: readonly string[],
  ): SkillEntry[] {
    if (!ids || ids.length === 0) return []
    const all = this.loadEntries(cwd, disabledIds)
    const byId = new Map(all.map((entry) => [entry.id, entry]))
    const out: SkillEntry[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      if (seen.has(id)) continue
      const found = byId.get(id)
      if (found && found.enabled) {
        seen.add(id)
        out.push(found)
      }
    }
    return out
  }
}
