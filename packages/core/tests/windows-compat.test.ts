import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const { mockExecFileAsync } = vi.hoisted(() => ({
  mockExecFileAsync: vi.fn(),
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
  },
  dialog: {
    showOpenDialog: vi.fn(),
  },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
    })),
    createFromPath: vi.fn(() => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
    })),
  },
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFile: (
      file: string,
      args: readonly string[],
      options: unknown,
      callback?: (err: Error | null, stdout?: string, stderr?: string) => void,
    ) => {
      const cb = typeof options === 'function' ? options : callback
      const opts = typeof options === 'function' ? undefined : options
      Promise.resolve(mockExecFileAsync(file, args, opts))
        .then((res) => {
          const out = (res as { stdout?: string; stderr?: string } | undefined) ?? {
            stdout: '',
            stderr: '',
          }
          cb?.(null, out.stdout ?? '', out.stderr ?? '')
        })
        .catch((err) => cb?.(err instanceof Error ? err : new Error(String(err))))
    },
  }
})

interface ZipEntryMeta {
  fullName: string
  length?: number
  isSymlink?: boolean
}

interface PetsModule {
  inspectAndExtractZip: (
    zipPath: string,
    extractDir: string,
    deps?: {
      platform?: NodeJS.Platform
      execFile?: (
        file: string,
        args: readonly string[],
        options: {
          maxBuffer?: number
          timeout?: number
          env?: NodeJS.ProcessEnv
          windowsHide?: boolean
        },
      ) => Promise<{ stdout: string; stderr: string }>
    },
  ) => Promise<void>
  parseWindowsZipInspectOutput: (stdout: string) => ZipEntryMeta[]
  validateZipEntries: (entries: ZipEntryMeta[], declaredTotalBytes?: number) => void
}

interface AttachmentRefLike {
  kind: string
  width?: number
  height?: number
  inlineText?: string
  pageCount?: number
}

interface AttachmentsModule {
  AttachmentService: new (userDataDir: string) => {
    ingestBuffer: (
      threadId: string,
      input: { name: string; mimeType: string; bytes: Uint8Array },
    ) => Promise<AttachmentRefLike>
  }
}

let petsMod!: PetsModule
let attachmentsMod!: AttachmentsModule

beforeAll(async () => {
  const petsPath = '../../../src/main/pets'
  const attachmentsPath = '../../../src/main/attachments'
  petsMod = (await import(petsPath)) as PetsModule
  attachmentsMod = (await import(attachmentsPath)) as AttachmentsModule
})

const originalPlatform = process.platform

function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  return fn().finally(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  })
}

function makeMinimalWebp(width: number, height: number): Buffer {
  // RIFF + VP8X chunk (30 bytes)
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  buf[24] = wMinus1 & 0xff
  buf[25] = (wMinus1 >> 8) & 0xff
  buf[26] = (wMinus1 >> 16) & 0xff
  buf[27] = hMinus1 & 0xff
  buf[28] = (hMinus1 >> 8) & 0xff
  buf[29] = (hMinus1 >> 16) & 0xff
  return buf
}

function makeSimplePdf(text: string): Buffer {
  const body = `BT /F1 12 Tf (${text}) Tj ET`
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj',
    `4 0 obj << /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj`,
    '%%EOF',
  ].join('\n')
  return Buffer.from(pdf, 'latin1')
}

function makeComplexFontEmptyPdf(): Buffer {
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 << /Subtype /Type0 /DescendantFonts [<< /Subtype /CIDFontType2 >>] >> >> >> >> endobj',
    '%%EOF',
  ].join('\n')
  return Buffer.from(pdf, 'latin1')
}

afterEach(() => {
  mockExecFileAsync.mockReset()
})

describe('Windows 运行时跨平台兼容性', () => {
  it('解析 PowerShell 导出的 zip 条目 JSON（数组、单对象与 BOM）', () => {
    expect(
      petsMod.parseWindowsZipInspectOutput(
        '\uFEFF[{"fullName":"cat/pet.json","length":128,"isSymlink":false}]',
      ),
    ).toEqual([{ fullName: 'cat/pet.json', length: 128, isSymlink: false }])

    expect(
      petsMod.parseWindowsZipInspectOutput(
        '{"fullName":"cat/pet.json","length":64,"isSymlink":false}',
      ),
    ).toEqual([{ fullName: 'cat/pet.json', length: 64, isSymlink: false }])

    expect(petsMod.parseWindowsZipInspectOutput('   ')).toEqual([])
  })

  it('校验 zip 条目严格拦截路径穿越、绝对路径、符号链接、超量条目与超限解压体积', () => {
    expect(() =>
      petsMod.validateZipEntries([
        { fullName: 'cat/pet.json', length: 256, isSymlink: false },
        { fullName: 'cat/spritesheet.webp', length: 4096, isSymlink: false },
      ]),
    ).not.toThrow()

    expect(() => petsMod.validateZipEntries([])).toThrow('压缩包内容无效或文件数量超限')
    expect(() =>
      petsMod.validateZipEntries([{ fullName: '../evil.json', length: 10, isSymlink: false }]),
    ).toThrow('非法路径穿越')
    expect(() =>
      petsMod.validateZipEntries([{ fullName: 'cat\\..\\evil.json', length: 10, isSymlink: false }]),
    ).toThrow('非法路径穿越')
    expect(() =>
      petsMod.validateZipEntries([
        { fullName: 'C:\\Windows\\evil.txt', length: 10, isSymlink: false },
      ]),
    ).toThrow('不安全的绝对路径')
    expect(() =>
      petsMod.validateZipEntries([{ fullName: '/etc/passwd', length: 10, isSymlink: false }]),
    ).toThrow('不安全的绝对路径')
    expect(() =>
      petsMod.validateZipEntries([{ fullName: 'cat/link', length: 10, isSymlink: true }]),
    ).toThrow('符号链接')

    const tooMany = Array.from({ length: 101 }, (_, i) => ({
      fullName: `f${i}.txt`,
      length: 10,
      isSymlink: false,
    }))
    expect(() => petsMod.validateZipEntries(tooMany)).toThrow('文件过多')

    expect(() =>
      petsMod.validateZipEntries([
        { fullName: 'huge.webp', length: 25 * 1024 * 1024, isSymlink: false },
      ]),
    ).toThrow('超过 24MB 上限')
  })

  it('Windows 导入 .zip 时调用 powershell.exe 先校验后解压，且拦截异常条目时不执行解压', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'yituo-win-zip-'))
    const zipPath = join(tmp, 'pet.zip')
    const extractDir = join(tmp, 'out')
    writeFileSync(zipPath, Buffer.from('PK\x03\x04dummy'))

    try {
      const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
      await petsMod.inspectAndExtractZip(zipPath, extractDir, {
        platform: 'win32',
        execFile: async (file, args, options) => {
          calls.push({ file, args, env: options.env })
          if (calls.length === 1) {
            return {
              stdout: JSON.stringify([
                { fullName: 'dog/pet.json', length: 120, isSymlink: false },
                { fullName: 'dog/spritesheet.webp', length: 2048, isSymlink: false },
              ]),
              stderr: '',
            }
          }
          return { stdout: '', stderr: '' }
        },
      })

      expect(calls).toHaveLength(2)
      expect(calls[0]!.file).toBe('powershell.exe')
      expect(calls[0]!.args[0]).toBe('-NoProfile')
      expect(calls[0]!.args[1]).toBe('-Command')
      expect(calls[0]!.env?.YITUO_ZIP_PATH).toBe(zipPath)
      expect(calls[1]!.file).toBe('powershell.exe')
      expect(calls[1]!.env?.YITUO_EXTRACT_DIR).toBe(extractDir)

      // 恶意路径穿越条目应在校验阶段拦截，不会触发第二次解压调用
      const badCalls: string[] = []
      await expect(
        petsMod.inspectAndExtractZip(zipPath, extractDir, {
          platform: 'win32',
          execFile: async (file) => {
            badCalls.push(file)
            return {
              stdout: JSON.stringify([{ fullName: '..\\escape.txt', length: 10, isSymlink: false }]),
              stderr: '',
            }
          },
        }),
      ).rejects.toThrow('非法路径穿越')
      expect(badCalls).toEqual(['powershell.exe'])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('Windows 处理大图 WebP 与 PDF 时绝不调用 macOS 专属 sips/osascript/python3', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'yituo-win-att-'))
    const service = new attachmentsMod.AttachmentService(tmp)

    try {
      await withPlatform('win32', async () => {
        // 1. 超过 1568px 的 WebP（nativeImage 返回空时，Windows 不调用 sips，直接稳定保留原图）
        const bigWebp = makeMinimalWebp(2400, 1800)
        const imgRef = await service.ingestBuffer('session_win_1', {
          name: 'wide.webp',
          mimeType: 'image/webp',
          bytes: bigWebp,
        })
        expect(imgRef.kind).toBe('image')
        expect(imgRef.width).toBe(2400)
        expect(imgRef.height).toBe(1800)

        // 2. 普通 PDF 走纯 JS 文本提取
        const pdfRef = await service.ingestBuffer('session_win_1', {
          name: 'hello.pdf',
          mimeType: 'application/pdf',
          bytes: makeSimplePdf('Hello Windows PDF'),
        })
        expect(pdfRef.kind).toBe('pdf')
        expect(pdfRef.inlineText).toContain('Hello Windows PDF')
        expect(pdfRef.pageCount).toBe(1)

        // 3. 含复杂 CIDFont 且纯 JS 提取为空的 PDF 在 Windows 稳定降级，不调用 osascript / python3
        const complexPdfRef = await service.ingestBuffer('session_win_1', {
          name: 'scan.pdf',
          mimeType: 'application/pdf',
          bytes: makeComplexFontEmptyPdf(),
        })
        expect(complexPdfRef.kind).toBe('pdf')
        expect(complexPdfRef.inlineText).toContain('扫描版 PDF')
        expect(mockExecFileAsync).not.toHaveBeenCalled()
      })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
