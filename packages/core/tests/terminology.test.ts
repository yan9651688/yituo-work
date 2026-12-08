import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = join(import.meta.dirname, '../../..')
const FORBIDDEN_TERM = '线程'

interface Violation {
  file: string
  line: number
  text: string
}

function collectSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const results: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(full))
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      results.push(full)
    }
  }
  return results.sort()
}

/**
 * 使用 TypeScript AST 扫描单段源码中的用户可见字符串字面量、模板字面量文本与 JSX 文本，
 * 自动跳过所有单行/多行/JSDoc/JSX 注释。
 */
function scanSourceTextForForbiddenTerm(fileLabel: string, sourceText: string, isTsx: boolean): Violation[] {
  if (!sourceText.includes(FORBIDDEN_TERM)) return []
  const violations: Violation[] = []
  const scriptKind = isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true, scriptKind)

  const visit = (node: ts.Node): void => {
    let text: string | undefined
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      text = node.text
    }

    if (text && text.includes(FORBIDDEN_TERM)) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      violations.push({
        file: fileLabel,
        line: pos.line + 1,
        text: text.trim().slice(0, 80),
      })
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

function scanDirectoryForForbiddenTerm(relDir: string): { fileCount: number; violations: Violation[] } {
  const absDir = join(REPO_ROOT, relDir)
  const files = collectSourceFiles(absDir)
  const violations: Violation[] = []

  for (const filePath of files) {
    const sourceText = readFileSync(filePath, 'utf8')
    const rel = relative(REPO_ROOT, filePath)
    violations.push(...scanSourceTextForForbiddenTerm(rel, sourceText, filePath.endsWith('.tsx')))
  }

  return { fileCount: files.length, violations }
}

function formatViolations(violations: Violation[]): string {
  return violations.map((v) => `${v.file}:${v.line} -> "${v.text}"`).join('\n')
}

describe('面向用户文案术语守卫（禁用「线程」）', () => {
  it('AST 扫描器跳过注释并精准捕获字符串、模板字面量与 JSX 文本中的禁用词', () => {
    const sample = `
      // 注释里的线程允许出现
      /* 多行注释里的线程也允许出现 */
      export function Demo() {
        const a = '正常会话'
        const b = '禁止出现线程字样'
        const c = \`模板\${a}线程\`
        return <button title="删除线程">{/* JSX 注释线程 */}新建线程</button>
      }
    `
    const hits = scanSourceTextForForbiddenTerm('sample.tsx', sample, true)
    expect(hits.map((h) => h.text)).toEqual([
      '禁止出现线程字样',
      '线程',
      '删除线程',
      '新建线程',
    ])
  })

  it('packages/core/src 中的用户可见文案不包含禁用词「线程」', () => {
    const { fileCount, violations } = scanDirectoryForForbiddenTerm('packages/core/src')
    expect(fileCount).toBeGreaterThan(0)
    expect(violations, formatViolations(violations)).toEqual([])
  })

  it('src/main 中的用户可见文案不包含禁用词「线程」', () => {
    const { fileCount, violations } = scanDirectoryForForbiddenTerm('src/main')
    expect(fileCount).toBeGreaterThan(0)
    expect(violations, formatViolations(violations)).toEqual([])
  })

  it('src/renderer 中的用户可见文案不包含禁用词「线程」', () => {
    const { fileCount, violations } = scanDirectoryForForbiddenTerm('src/renderer')
    expect(fileCount).toBeGreaterThan(0)
    expect(violations, formatViolations(violations)).toEqual([])
  })
})
