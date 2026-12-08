# E2 跨模型无缝接力上下文投影策略实测报告（5 个真实单测隔离仓库）

- 运行模式：`offline-apiyituo-sim`
- 接力三厂商：`gpt-5.4` / `claude-sonnet-4-6` / `deepseek-v4.1`

## 1. 三组策略汇总对比

| 策略 | 单测通过数 | 通过率 | 跨切换返工轮数 | 平均总 Token/任务 | 额外交接 Token | 平均切换首字延迟(ms) |
|---|---:|---:|---:|---:|---:|---:|
| `pure` | 5/5 | 100% | 5 | 12579 | 0 | 1.27 |
| `working-memory` | 5/5 | 100% | 0 | 10701 | 0 | 0.71 |
| `handoff-brief` | 5/5 | 100% | 0 | 11318 | 1246 | 1.21 |

## 2. 5 个隔离编码任务明细（working-memory 推荐组）

| 任务 | 跨厂商接力路径 | 真实单测 | 返工轮数 | 总轮数 | 总 Token |
|---|---|---|---|---:|---:|
| `task-01-retry-backoff` | codex → claude → deepseek | PASS | 0 | 6 | 11392 |
| `task-02-sse-frame` | claude → deepseek → codex | PASS | 0 | 6 | 11470 |
| `task-03-token-router` | deepseek → codex → claude | PASS | 0 | 6 | 10097 |
| `task-04-path-guard` | codex → deepseek → claude | PASS | 0 | 6 | 10225 |
| `task-05-diff-stats` | claude → codex → deepseek | PASS | 0 | 6 | 10322 |
