# E1 协议路由对比与 6 条跨厂商切换路径实测报告

- 运行模式：`offline-apiyituo-sim`
- 评测三厂商模型：`gpt-5.4`（Codex）、`claude-sonnet-4-6`（Claude）、`deepseek-v4.1`（DeepSeek）

## 1. 原生端点直连 vs 统一 /v1/chat/completions

| 厂商 | 模型 | 方案 | 协议 | HTTP 状态 | 错误率 | 推理/签名保真 | 工具语义保真 | 第2轮缓存命中(tokens/率) | 平均TTFT(ms) | 报错说明 |
|---|---|---|---|---|---:|---|---|---|---:|---|
| codex | `gpt-5.4` | native | `openai-responses` | 200,200 | 0% | PASS | PASS | 576 (72%) | 9.06 | - |
| codex | `gpt-5.4` | unified-chat | `openai-chat` | 400 | 100% | LOSS | LOSS | 0 (0%) | 0 | 400: {"message":"codex channel: /v1/chat/completions endpoint not supported","type":"invalid_request_error"} |
| claude | `claude-sonnet-4-6` | native | `anthropic-messages` | 200,200 | 0% | PASS | PASS | 602 (78%) | 2.73 | - |
| claude | `claude-sonnet-4-6` | unified-chat | `openai-chat` | 200,200 | 0% | LOSS | LOSS | 0 (0%) | 0.77 | - |
| deepseek | `deepseek-v4.1` | native | `deepseek-chat` | 200,200 | 0% | PASS | PASS | 520 (70%) | 0.94 | - |
| deepseek | `deepseek-v4.1` | unified-chat | `openai-chat` | 200,200 | 0% | LOSS | PASS | 510 (70%) | 0.55 | - |

## 2. 跨三厂商 6 条定向切换路径验收

| 路径 | 各步 HTTP & stopReason | 结论 |
|---|---|---|
| 1. Codex → Claude | 1:codex(200/toolUse) → 2:claude(200/stop) | PASS |
| 2. Claude → DeepSeek(v4.1) | 1:claude(200/toolUse) → 2:deepseek(200/stop) | PASS |
| 3. DeepSeek(v4.1) → Codex | 1:deepseek(200/toolUse) → 2:codex(200/stop) | PASS |
| 4. Codex → Claude → Codex（切走再切回原厂商） | 1:codex(200/toolUse) → 2:claude(200/toolUse) → 3:codex(200/stop) | PASS |
| 5. Claude → DeepSeek(v4.1) → Claude（切走再切回原厂商） | 1:claude(200/toolUse) → 2:deepseek(200/toolUse) → 3:claude(200/stop) | PASS |
| 6. 工具执行中断后立刻切模型（Codex[工具中断] → DeepSeek → Claude） | 1:codex(200/toolUse) → 2:deepseek(200/toolUse) → 3:claude(200/stop) | PASS |
