/**
 * 实验 E1：易拓中继协议路由对比 + 跨 Codex / Claude / DeepSeek(deepseek-v4.1) 6 条定向切换路径验收
 *
 * 运行模式：
 * - 默认离线高保真仿真模式（镜像 apiyituo 源码真实边界）：`bun run exp:e1`
 * - 真实易拓通道模式（由你通过环境变量注入，不入库不写日志）：
 *   YITUO_LIVE_API_KEY=sk-... [YITUO_LIVE_BASE_URL=https://www.yituohub.si/v1] bun run exp:e1
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createCoreTools,
  discoverModelsForToken,
  streamModel,
  type ActiveModelBinding,
  type CanonicalMessage,
  type ModelDescriptor,
  type TokenPoolEntry,
  type Vendor,
  type WireProtocol,
} from '../packages/core/src/index'
import { YituoSimGateway } from './lib/yituo-sim-gateway'

interface RouteBenchResult {
  vendor: Vendor
  modelId: string
  strategy: 'native' | 'unified-chat'
  protocol: WireProtocol
  httpStatuses: number[]
  errorRate: number
  reasoningFidelity: boolean
  toolCallStable: boolean
  cacheReadTokensRound2: number
  cacheHitRatioRound2: number
  avgTtftMs: number
  firstError?: string
}

interface SwitchPathResult {
  pathName: string
  steps: Array<{
    step: string
    modelId: string
    protocol: WireProtocol
    httpStatus: number
    stopReason: string
    error?: string
  }>
  allHttp200: boolean
}

function pickModelByVendor(models: ModelDescriptor[], vendor: 'codex' | 'claude' | 'deepseek'): ModelDescriptor {
  const preferredOrder: Record<typeof vendor, string[]> = {
    codex: ['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.5'],
    claude: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-sonnet-4-5-20250929'],
    deepseek: ['deepseek-v4.1', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-reasoner', 'deepseek-chat'],
  }
  const pool = models.filter((m) => m.vendor === vendor)
  for (const id of preferredOrder[vendor]) {
    const found = pool.find((m) => m.id === id)
    if (found) return found
  }
  if (pool[0]) return pool[0]
  throw new Error(`令牌模型池中未发现 ${vendor} 模型，请确认分组权限或补充扩展令牌`)
}

async function runVendorBenchmark(
  model: ModelDescriptor,
  token: TokenPoolEntry,
  strategy: 'native' | 'unified-chat',
  simGateway?: YituoSimGateway,
): Promise<RouteBenchResult> {
  const tools = createCoreTools()
  const protocol: WireProtocol = strategy === 'native' ? model.protocol : 'openai-chat'
  const binding: ActiveModelBinding = {
    model,
    token,
    thinkingLevel: 'high',
    protocolOverride: strategy === 'unified-chat' ? 'openai-chat' : undefined,
  }

  const baseSystem: CanonicalMessage = {
    role: 'system',
    content: '你是资深 TypeScript 工程师。' + '请严谨分析并优先通过工具核实文件。'.repeat(25),
    timestamp: Date.now(),
  }

  let turnCounter = 0
  if (simGateway) {
    simGateway.clearState()
    simGateway.setPlanner(({ model: m }) => {
      turnCounter++
      if (turnCounter === 1) {
        return {
          thinking: `定位文件并检查实现（${m}）`,
          text: '先读取目标文件。',
          toolCalls: [{ id: `tc_e1_${m}_1`, name: 'read', arguments: { path: 'package.json' } }],
        }
      }
      return {
        thinking: `已完成核对（${m}）`,
        text: '核对完成，返回结论 OK。',
      }
    })
  }

  const httpStatuses: number[] = []
  const ttfts: number[] = []
  let firstError: string | undefined
  let reasoningFidelity = false
  let toolCallStable = false
  let cacheReadTokensRound2 = 0
  let cacheHitRatioRound2 = 0

  // 第 1 轮：触发带 reasoning 的工具调用（冷缓存写入）
  const r1History: CanonicalMessage[] = [
    baseSystem,
    { role: 'user', content: '请调用 read 工具查看 package.json，然后给出结论。', timestamp: Date.now() },
  ]
  const out1 = await streamModel({
    binding,
    messages: r1History,
    tools,
    promptCacheKey: `e1-bench-${model.vendor}-${strategy}`,
    enablePromptCache: true,
  })
  httpStatuses.push(out1.metrics.httpStatus)
  if (out1.metrics.ttftMs !== null) ttfts.push(out1.metrics.ttftMs)
  if (out1.message.stopReason === 'error') {
    firstError = out1.message.errorMessage
  } else {
    const hasThinking = out1.message.content.some((b) => b.type === 'thinking' && (Boolean(b.thinkingSignature) || Boolean(b.thinking)))
    const tc = out1.message.content.find((b) => b.type === 'toolCall')
    reasoningFidelity = hasThinking
    toolCallStable = Boolean(tc)

    // 第 2 轮：回传 toolResult（含 isError 语义与前缀复用，测试 Prompt Cache 命中）
    const r2History: CanonicalMessage[] = [
      ...r1History,
      out1.message,
      ...(tc && tc.type === 'toolCall'
        ? [
            {
              role: 'toolResult' as const,
              toolCallId: tc.id,
              toolName: tc.name,
              content: [{ type: 'text' as const, text: '{"name":"yituo-work","version":"0.1.0"}' }],
              isError: false,
              timestamp: Date.now(),
            },
          ]
        : [{ role: 'user' as const, content: '继续总结 package.json 内容。', timestamp: Date.now() }]),
    ]

    const out2 = await streamModel({
      binding,
      messages: r2History,
      tools,
      promptCacheKey: `e1-bench-${model.vendor}-${strategy}`,
      enablePromptCache: true,
    })
    httpStatuses.push(out2.metrics.httpStatus)
    if (out2.metrics.ttftMs !== null) ttfts.push(out2.metrics.ttftMs)
    if (out2.message.stopReason === 'error') {
      firstError = out2.message.errorMessage
    } else {
      cacheReadTokensRound2 = out2.message.usage.cacheReadTokens
      const denom = Math.max(1, out2.message.usage.inputTokens + out2.message.usage.cacheReadTokens)
      cacheHitRatioRound2 = Number((cacheReadTokensRound2 / denom).toFixed(3))
      if (simGateway) {
        const lastAudit = simGateway.auditLog.at(-1)
        if (lastAudit) {
          reasoningFidelity = reasoningFidelity && lastAudit.preservedThinkingSignature
          toolCallStable = toolCallStable && lastAudit.preservedToolErrorFlag
        }
      }
    }
  }

  const failed = httpStatuses.filter((s) => s !== 200).length
  return {
    vendor: model.vendor,
    modelId: model.id,
    strategy,
    protocol,
    httpStatuses,
    errorRate: Number((failed / Math.max(1, httpStatuses.length)).toFixed(3)),
    reasoningFidelity,
    toolCallStable,
    cacheReadTokensRound2,
    cacheHitRatioRound2,
    avgTtftMs: ttfts.length ? Number((ttfts.reduce((a, b) => a + b, 0) / ttfts.length).toFixed(2)) : 0,
    firstError,
  }
}

/** 验证跨 Codex / Claude / DeepSeek(deepseek-v4.1) 全部 6 条定向切换路径（含切走再切回、工具中断立刻切换） */
async function runSixSwitchPaths(
  bindings: Record<'codex' | 'claude' | 'deepseek', ActiveModelBinding>,
  simGateway?: YituoSimGateway,
): Promise<SwitchPathResult[]> {
  const tools = createCoreTools()
  const routes: Array<{
    name: string
    sequence: Array<'codex' | 'claude' | 'deepseek'>
    interruptToolBeforeLast?: boolean
  }> = [
    { name: '1. Codex → Claude', sequence: ['codex', 'claude'] },
    { name: '2. Claude → DeepSeek(v4.1)', sequence: ['claude', 'deepseek'] },
    { name: '3. DeepSeek(v4.1) → Codex', sequence: ['deepseek', 'codex'] },
    { name: '4. Codex → Claude → Codex（切走再切回原厂商）', sequence: ['codex', 'claude', 'codex'] },
    { name: '5. Claude → DeepSeek(v4.1) → Claude（切走再切回原厂商）', sequence: ['claude', 'deepseek', 'claude'] },
    { name: '6. 工具执行中断后立刻切模型（Codex[工具中断] → DeepSeek → Claude）', sequence: ['codex', 'deepseek', 'claude'], interruptToolBeforeLast: true },
  ]

  const results: SwitchPathResult[] = []

  for (const route of routes) {
    const history: CanonicalMessage[] = [
      { role: 'system', content: '你是跨模型接力测试助手，请简短回复并遵循工具调用约定。', timestamp: Date.now() },
      { role: 'user', content: `开始执行切换路径测试：${route.name}`, timestamp: Date.now() },
    ]
    const steps: SwitchPathResult['steps'] = []

    for (let i = 0; i < route.sequence.length; i++) {
      const vendor = route.sequence[i]!
      const binding = bindings[vendor]
      const isLast = i === route.sequence.length - 1

      if (simGateway) {
        simGateway.setPlanner(({ model }) => {
          if (i === 0) {
            return {
              thinking: `第一棒思考（${model}）`,
              text: '我先发起一个工具调用检查状态。',
              toolCalls: [{ id: `call_switch_${route.name.slice(0, 1)}_${i}|fc_${'a'.repeat(40)}`, name: 'read', arguments: { path: 'package.json' } }],
            }
          }
          if (!isLast) {
            return {
              thinking: `中间棒思考（${model}）`,
              text: `已接手上一棒上下文并继续推进（${model}）。`,
              toolCalls: [{ id: `call_mid_${i}`, name: 'bash', arguments: { command: 'echo ok' } }],
            }
          }
          return {
            thinking: `收尾棒思考（${model}）`,
            text: `所有上下文完整接收，${model} 收尾确认完成。`,
          }
        })
      }

      const out = await streamModel({
        binding,
        messages: history,
        tools,
        promptCacheKey: `e1-switch-${route.name}`,
      })
      steps.push({
        step: `${i + 1}:${vendor}`,
        modelId: binding.model.id,
        protocol: out.metrics.protocol,
        httpStatus: out.metrics.httpStatus,
        stopReason: out.message.stopReason,
        error: out.message.errorMessage,
      })

      history.push(out.message)

      const toolCalls = out.message.content.filter((b) => b.type === 'toolCall')
      if (toolCalls.length > 0) {
        if (route.interruptToolBeforeLast && i === 0) {
          // 刻意模拟：工具执行被用户中途取消，没有写入真实 toolResult，并且夹入一条残缺 aborted 消息后立刻切换下一厂商！
          history.push({
            role: 'assistant',
            vendor,
            protocol: out.metrics.protocol,
            model: binding.model.id,
            content: [{ type: 'thinking', thinking: 'aborted half thought', thinkingSignature: 'broken' }],
            usage: out.message.usage,
            stopReason: 'aborted',
            timestamp: Date.now(),
          })
          history.push({
            role: 'user',
            content: '刚刚工具执行中断了，请新模型直接接力继续。',
            timestamp: Date.now(),
          })
        } else {
          for (const tc of toolCalls) {
            if (tc.type !== 'toolCall') continue
            history.push({
              role: 'toolResult',
              toolCallId: tc.id,
              toolName: tc.name,
              content: [{ type: 'text', text: '{"ok":true}' }],
              isError: false,
              timestamp: Date.now(),
            })
          }
        }
      } else if (!isLast) {
        history.push({ role: 'user', content: '请下一棒模型继续确认。', timestamp: Date.now() })
      }
    }

    results.push({
      pathName: route.name,
      steps,
      allHttp200: steps.every((s) => s.httpStatus === 200 && s.stopReason !== 'error'),
    })
  }

  return results
}

async function main(): Promise<void> {
  const liveKey = process.env.YITUO_LIVE_API_KEY?.trim()
  const isLive = Boolean(liveKey)
  const sim = isLive ? undefined : new YituoSimGateway()
  const baseUrl = isLive
    ? (process.env.YITUO_LIVE_BASE_URL?.trim() || 'https://www.yituohub.si/v1')
    : await sim!.start()

  try {
    const primaryToken: TokenPoolEntry = {
      id: 'primary',
      label: isLive ? '实测主令牌' : '仿真默认令牌',
      group: 'default',
      source: 'device-auth',
      apiKey: liveKey || 'sk-sim-primary',
      baseUrl,
    }

    const models = await discoverModelsForToken(primaryToken)
    const codexModel = pickModelByVendor(models, 'codex')
    const claudeModel = pickModelByVendor(models, 'claude')
    const deepseekModel = pickModelByVendor(models, 'deepseek')

    const benchmarks: RouteBenchResult[] = []
    for (const model of [codexModel, claudeModel, deepseekModel]) {
      benchmarks.push(await runVendorBenchmark(model, primaryToken, 'native', sim))
      benchmarks.push(await runVendorBenchmark(model, primaryToken, 'unified-chat', sim))
    }

    const switchResults = await runSixSwitchPaths(
      {
        codex: { model: codexModel, token: primaryToken, thinkingLevel: 'high' },
        claude: { model: claudeModel, token: primaryToken, thinkingLevel: 'high' },
        deepseek: { model: deepseekModel, token: primaryToken, thinkingLevel: 'high' },
      },
      sim,
    )

    const reportDir = join(import.meta.dirname, 'results')
    mkdirSync(reportDir, { recursive: true })
    const payload = {
      mode: isLive ? 'live-yituo' : 'offline-apiyituo-sim',
      generatedAt: new Date().toISOString(),
      benchmarks,
      switchResults,
    }
    writeFileSync(join(reportDir, 'e1-report.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')

    const mdLines = [
      `# E1 协议路由对比与 6 条跨厂商切换路径实测报告`,
      ``,
      `- 运行模式：\`${payload.mode}\``,
      `- 评测三厂商模型：\`${codexModel.id}\`（Codex）、\`${claudeModel.id}\`（Claude）、\`${deepseekModel.id}\`（DeepSeek）`,
      ``,
      `## 1. 原生端点直连 vs 统一 /v1/chat/completions`,
      ``,
      `| 厂商 | 模型 | 方案 | 协议 | HTTP 状态 | 错误率 | 推理/签名保真 | 工具语义保真 | 第2轮缓存命中(tokens/率) | 平均TTFT(ms) | 报错说明 |`,
      `|---|---|---|---|---|---:|---|---|---|---:|---|`,
      ...benchmarks.map(
        (b) =>
          `| ${b.vendor} | \`${b.modelId}\` | ${b.strategy} | \`${b.protocol}\` | ${b.httpStatuses.join(',')} | ${(b.errorRate * 100).toFixed(0)}% | ${b.reasoningFidelity ? 'PASS' : 'LOSS'} | ${b.toolCallStable ? 'PASS' : 'LOSS'} | ${b.cacheReadTokensRound2} (${(b.cacheHitRatioRound2 * 100).toFixed(0)}%) | ${b.avgTtftMs} | ${b.firstError ?? '-'} |`,
      ),
      ``,
      `## 2. 跨三厂商 6 条定向切换路径验收`,
      ``,
      `| 路径 | 各步 HTTP & stopReason | 结论 |`,
      `|---|---|---|`,
      ...switchResults.map(
        (r) =>
          `| ${r.pathName} | ${r.steps.map((s) => `${s.step}(${s.httpStatus}/${s.stopReason})`).join(' → ')} | ${r.allHttp200 ? 'PASS' : 'FAIL'} |`,
      ),
    ]
    writeFileSync(join(reportDir, 'e1-report.md'), `${mdLines.join('\n')}\n`, 'utf8')

    console.log(mdLines.join('\n'))
    const allSwitchPass = switchResults.every((r) => r.allHttp200)
    const allNativePass = benchmarks.filter((b) => b.strategy === 'native').every((b) => b.errorRate === 0)
    if (!allSwitchPass || !allNativePass) {
      process.exitCode = 1
    }
  } finally {
    await sim?.stop()
  }
}

void main()
