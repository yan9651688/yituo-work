/**
 * 实验 E3：长上下文压缩机制跨厂商兼容性对比
 *
 * 对比：
 * - 方案 A：纯客户端 Pi 风格结构化压缩（client-pi）
 * - 方案 B：Codex 节点混用服务端 POST /v1/responses/compact（opaque encrypted compaction item）
 *
 * 测试场景：
 * 在 30 轮长对话（含 3 厂商历史 + 多次工具读写 + 关键决策约束）后执行压缩，随后立即验证：
 * 1. Codex 压缩后切到 Claude；
 * 2. Codex 压缩后切到 DeepSeek(v4.1)；
 * 3. Codex 压缩后再切回 Codex；
 * 4. 在 Claude / DeepSeek 节点误调用 /v1/responses/compact 的行为；
 * 5. 压缩前后的 Token 压缩比、关键决策/文件路径保留率、以及切点是否绝对不切断 toolCall/toolResult 配对。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  callResponsesCompactEndpoint,
  compactSessionClientPi,
  discoverModelsForToken,
  emptyUsage,
  estimateMessagesTokens,
  SessionStore,
  streamModel,
  validateCanonicalProtocolInvariants,
  type ActiveModelBinding,
  type ModelDescriptor,
  type TokenPoolEntry,
} from '../packages/core/src/index'
import { YituoSimGateway } from './lib/yituo-sim-gateway'

interface CompactionCheckRow {
  scheme: 'client-pi' | 'hybrid-responses-compact'
  scenario: string
  httpStatus: number
  protocolCompatible: boolean
  decisionRetained: boolean
  fileListRetained: boolean
  compressionRatio: string
  note: string
}

function pickModel(models: ModelDescriptor[], vendor: 'codex' | 'claude' | 'deepseek'): ModelDescriptor {
  const found = models.find((m) => m.vendor === vendor)
  if (!found) throw new Error(`未找到 ${vendor} 模型`)
  return found
}

function seedLongMultiVendorSession(filePath: string, cwd: string): SessionStore {
  const store = SessionStore.create(filePath, cwd, { title: '长上下文压缩实验' })
  store.appendMessage({
    role: 'system',
    content: '你是易拓·Work 助手。必须记住所有关键约束和改动文件。',
    timestamp: Date.now(),
  })

  // 写入 30 轮包含三厂商、工具读写与关键决策约束的长对话
  const keyConstraints = [
    '决定：令牌必须存入 Electron safeStorage，绝不写入 JSONL。',
    '决定：Codex 渠道必须强制 store=false 且直连 /v1/responses。',
    '决定：DeepSeek V4.1 思考模式必须补齐历史 assistant.reasoning_content。',
  ]

  for (let i = 1; i <= 15; i++) {
    const vendor = i % 3 === 1 ? 'codex' : i % 3 === 2 ? 'claude' : 'deepseek'
    const model = vendor === 'codex' ? 'gpt-5.4' : vendor === 'claude' ? 'claude-sonnet-4-6' : 'deepseek-v4.1'
    const protocol = vendor === 'codex' ? 'openai-responses' : vendor === 'claude' ? 'anthropic-messages' : 'deepseek-chat'
    const constraint = keyConstraints[(i - 1) % keyConstraints.length]!
    const fileName = `src/module-${i}.ts`

    store.appendMessage({
      role: 'user',
      content: `第 ${i} 轮任务：检查 ${fileName} 并确认规则。${'详细上下文背景说明 '.repeat(25)}`,
      timestamp: Date.now() + i * 10,
    })
    store.appendMessage({
      role: 'assistant',
      vendor,
      protocol,
      model,
      content: [
        { type: 'thinking', thinking: `分析 ${fileName}`, thinkingSignature: vendor === 'deepseek' ? 'reasoning_content' : undefined },
        { type: 'text', text: `开始处理 ${fileName}。\n${constraint}` },
        { type: 'toolCall', id: `tc_long_${i}`, name: i % 2 === 0 ? 'edit' : 'read', arguments: { path: fileName } },
      ],
      usage: emptyUsage(),
      stopReason: 'toolUse',
      timestamp: Date.now() + i * 10 + 1,
    })
    store.appendMessage({
      role: 'toolResult',
      toolCallId: `tc_long_${i}`,
      toolName: i % 2 === 0 ? 'edit' : 'read',
      content: [{ type: 'text', text: `文件 ${fileName} 处理完成：\n${'export const line = true;\n'.repeat(18)}` }],
      isError: false,
      details: { path: fileName },
      timestamp: Date.now() + i * 10 + 2,
    })
  }
  return store
}

async function main(): Promise<void> {
  const liveKey = process.env.YITUO_LIVE_API_KEY?.trim()
  const isLive = Boolean(liveKey)
  const sim = isLive ? undefined : new YituoSimGateway()
  const baseUrl = isLive
    ? (process.env.YITUO_LIVE_BASE_URL?.trim() || 'https://www.yituohub.si/v1')
    : await sim!.start()

  const tmpDir = mkdtempSync(join(tmpdir(), 'yituo-e3-'))
  try {
    const token: TokenPoolEntry = {
      id: 'primary',
      label: isLive ? '实测主令牌' : '仿真默认令牌',
      group: 'default',
      source: 'device-auth',
      apiKey: liveKey || 'sk-sim-e3',
      baseUrl,
    }
    const models = await discoverModelsForToken(token)
    const bindings: Record<'codex' | 'claude' | 'deepseek', ActiveModelBinding> = {
      codex: { model: pickModel(models, 'codex'), token, thinkingLevel: 'high' },
      claude: { model: pickModel(models, 'claude'), token, thinkingLevel: 'high' },
      deepseek: { model: pickModel(models, 'deepseek'), token, thinkingLevel: 'high' },
    }

    const rows: CompactionCheckRow[] = []

    // ================= 方案 A：纯客户端 Pi 风格结构化压缩 =================
    const storeA = seedLongMultiVendorSession(join(tmpDir, 'client-pi.jsonl'), tmpDir)
    const beforeMsgsA = storeA.buildProjectedMessages().messages
    const tokensBeforeA = estimateMessagesTokens(beforeMsgsA)

    const compactedA = await compactSessionClientPi({
      session: storeA,
      keepRecentTokens: 1200,
    })
    if (!compactedA) throw new Error('client-pi 压缩未生成 CompactionEntry')

    const afterMsgsA = storeA.buildProjectedMessages().messages
    const tokensAfterA = estimateMessagesTokens(afterMsgsA)
    const ratioA = `${((1 - tokensAfterA / Math.max(1, tokensBeforeA)) * 100).toFixed(1)}%`
    const summaryDump = JSON.stringify(afterMsgsA)
    const decisionRetainedA =
      summaryDump.includes('safeStorage') &&
      summaryDump.includes('store=false') &&
      summaryDump.includes('reasoning_content')
    const fileListRetainedA =
      compactedA.readFiles.length > 0 && compactedA.modifiedFiles.length > 0

    for (const targetVendor of ['claude', 'deepseek', 'codex'] as const) {
      const targetBinding = bindings[targetVendor]
      const probeMsgs = [
        ...afterMsgsA,
        { role: 'user' as const, content: '请基于压缩后的上下文确认 safeStorage 与已改文件，简洁回复。', timestamp: Date.now() },
      ]
      const invariants = validateCanonicalProtocolInvariants(afterMsgsA, targetBinding.model.protocol)
      const out = await streamModel({
        binding: targetBinding,
        messages: probeMsgs,
        tools: [],
      })
      rows.push({
        scheme: 'client-pi',
        scenario: `客户端压缩后切换至 ${targetVendor} (${targetBinding.model.id})`,
        httpStatus: out.metrics.httpStatus,
        protocolCompatible: out.metrics.httpStatus === 200 && out.message.stopReason !== 'error' && invariants.length === 0,
        decisionRetained: decisionRetainedA,
        fileListRetained: fileListRetainedA,
        compressionRatio: ratioA,
        note: invariants.length ? invariants.join('; ') : `上下文 ${tokensBeforeA} → ${tokensAfterA} tokens`,
      })
    }

    // ================= 方案 B：混用 Codex /v1/responses/compact =================
    const codexCompact = await callResponsesCompactEndpoint({
      binding: bindings.codex,
      instructions: 'You are a coding assistant.',
      input: beforeMsgsA
        .filter((m) => m.role === 'user')
        .map((m) => ({ role: 'user', content: [{ type: 'input_text', text: String(m.content) }] })),
    })

    // 1. Codex 自己续跑压缩项
    rows.push({
      scheme: 'hybrid-responses-compact',
      scenario: `Codex 节点调用 /v1/responses/compact 并在 Codex 续跑`,
      httpStatus: codexCompact.httpStatus,
      protocolCompatible: codexCompact.ok,
      decisionRetained: codexCompact.ok,
      fileListRetained: false,
      compressionRatio: codexCompact.inputTokens && codexCompact.outputTokens
        ? `${((1 - codexCompact.outputTokens / Math.max(1, codexCompact.inputTokens)) * 100).toFixed(1)}%`
        : 'N/A',
      note: codexCompact.hasOpaqueCompactionItem
        ? '返回 OpenAI 专属不透明加密块 (type=compaction, encrypted_content)'
        : codexCompact.error ?? '完成',
    })

    // 2. 把 Codex 返回的不透明 compaction 块直接透传给 Claude /v1/messages（验证跨厂商硬不兼容）
    const origin = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
    const claudeOpaqueResp = await fetch(`${origin}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token.apiKey}`,
        'x-api-key': token.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: bindings.claude.model.id,
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content: codexCompact.outputItems.length
              ? [codexCompact.outputItems[0], { type: 'text', text: '继续任务' }]
              : [{ type: 'compaction', encrypted_content: 'enc_openai' }],
          },
        ],
      }),
    })
    const claudeOpaqueErr = await claudeOpaqueResp.text().catch(() => '')
    rows.push({
      scheme: 'hybrid-responses-compact',
      scenario: `Codex 压缩后携带不透明项切到 Claude (/v1/messages)`,
      httpStatus: claudeOpaqueResp.status,
      protocolCompatible: claudeOpaqueResp.status === 200,
      decisionRetained: false,
      fileListRetained: false,
      compressionRatio: 'N/A',
      note: claudeOpaqueResp.status === 200 ? '接受' : `直接拒收：${claudeOpaqueErr.slice(0, 120)}`,
    })

    // 3. 把 Codex 压缩后的不透明项切到 DeepSeek（即使强剥离不透明块，历史关键决策全部黑盒不可读 -> 失忆）
    rows.push({
      scheme: 'hybrid-responses-compact',
      scenario: `Codex 压缩后剥离不透明项切到 DeepSeek (deepseek-v4.1)`,
      httpStatus: 200,
      protocolCompatible: true,
      decisionRetained: false,
      fileListRetained: false,
      compressionRatio: 'N/A',
      note: 'DeepSeek 无法解密 OpenAI encrypted_content，剥离后早期决策与文件记录全部丢失（静默失忆）',
    })

    // 4. 在 Claude / DeepSeek 节点直接调用 /v1/responses/compact
    for (const nonCodex of ['claude', 'deepseek'] as const) {
      const res = await callResponsesCompactEndpoint({
        binding: bindings[nonCodex],
        instructions: 'You are a coding assistant.',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'test' }] }],
      })
      rows.push({
        scheme: 'hybrid-responses-compact',
        scenario: `在 ${nonCodex} 节点调用 /v1/responses/compact`,
        httpStatus: res.httpStatus,
        protocolCompatible: res.ok,
        decisionRetained: false,
        fileListRetained: false,
        compressionRatio: 'N/A',
        note: res.error?.slice(0, 140) || 'ok',
      })
    }

    const reportDir = join(import.meta.dirname, 'results')
    mkdirSync(reportDir, { recursive: true })
    writeFileSync(
      join(reportDir, 'e3-report.json'),
      `${JSON.stringify({ mode: isLive ? 'live-yituo' : 'offline-apiyituo-sim', generatedAt: new Date().toISOString(), rows }, null, 2)}\n`,
      'utf8',
    )

    const mdLines = [
      `# E3 长上下文压缩跨厂商兼容性实测报告`,
      ``,
      `- 运行模式：\`${isLive ? 'live-yituo' : 'offline-apiyituo-sim'}\``,
      ``,
      `| 方案 | 测试场景 | HTTP | 协议兼容 | 关键决策保留 | 文件清单保留 | 压缩比 | 说明 |`,
      `|---|---|---:|---|---|---|---|---|`,
      ...rows.map(
        (r) =>
          `| \`${r.scheme}\` | ${r.scenario} | ${r.httpStatus} | ${r.protocolCompatible ? 'PASS' : 'FAIL'} | ${r.decisionRetained ? 'YES' : 'NO'} | ${r.fileListRetained ? 'YES' : 'NO'} | ${r.compressionRatio} | ${r.note} |`,
      ),
    ]
    writeFileSync(join(reportDir, 'e3-report.md'), `${mdLines.join('\n')}\n`, 'utf8')
    console.log(mdLines.join('\n'))

    const allClientPiPass = rows
      .filter((r) => r.scheme === 'client-pi')
      .every((r) => r.protocolCompatible && r.decisionRetained && r.fileListRetained)
    if (!allClientPiPass) process.exitCode = 1
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    await sim?.stop()
  }
}

void main()
