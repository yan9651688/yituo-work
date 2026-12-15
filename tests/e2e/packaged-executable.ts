import { expect, test } from '@playwright/test'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'

export function packagedExecutable(): string {
  const explicit = process.env.YITUO_WORK_PACKAGED_EXE
  const file = explicit ?? resolve(import.meta.dirname, '../../release/mac-arm64/易拓·Work.app/Contents/MacOS/易拓·Work')
  const info = statSync(file, { throwIfNoEntry: false })
  test.skip(explicit === undefined && !info, '请先打包应用或设置 YITUO_WORK_PACKAGED_EXE')
  expect(info?.isFile(), `找不到打包应用：${file}`).toBe(true)
  return file
}
