# E3 长上下文压缩跨厂商兼容性实测报告

- 运行模式：`offline-apiyituo-sim`

| 方案 | 测试场景 | HTTP | 协议兼容 | 关键决策保留 | 文件清单保留 | 压缩比 | 说明 |
|---|---|---:|---|---|---|---|---|
| `client-pi` | 客户端压缩后切换至 claude (claude-sonnet-4-6) | 200 | PASS | YES | YES | 56.5% | 上下文 5263 → 2292 tokens |
| `client-pi` | 客户端压缩后切换至 deepseek (deepseek-v4.1) | 200 | PASS | YES | YES | 56.5% | 上下文 5263 → 2292 tokens |
| `client-pi` | 客户端压缩后切换至 codex (gpt-5.4) | 200 | PASS | YES | YES | 56.5% | 上下文 5263 → 2292 tokens |
| `hybrid-responses-compact` | Codex 节点调用 /v1/responses/compact 并在 Codex 续跑 | 200 | PASS | YES | NO | 92.6% | 返回 OpenAI 专属不透明加密块 (type=compaction, encrypted_content) |
| `hybrid-responses-compact` | Codex 压缩后携带不透明项切到 Claude (/v1/messages) | 400 | FAIL | NO | NO | N/A | 直接拒收：{"error":{"message":"invalid content block type: compaction","type":"invalid_request_error"}} |
| `hybrid-responses-compact` | Codex 压缩后剥离不透明项切到 DeepSeek (deepseek-v4.1) | 200 | PASS | NO | NO | N/A | DeepSeek 无法解密 OpenAI encrypted_content，剥离后早期决策与文件记录全部丢失（静默失忆） |
| `hybrid-responses-compact` | 在 claude 节点调用 /v1/responses/compact | 400 | FAIL | NO | NO | N/A | {"error":{"message":"unsupported endpoint \"/v1/responses/compact\" for model claude-sonnet-4-6","type":"invalid_request_error"}} |
| `hybrid-responses-compact` | 在 deepseek 节点调用 /v1/responses/compact | 400 | FAIL | NO | NO | N/A | {"error":{"message":"unsupported endpoint \"/v1/responses/compact\" for model deepseek-v4.1","type":"invalid_request_error"}} |
