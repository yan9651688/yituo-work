# E4 Electron 运行时隔离对比实测报告（主进程 vs utilityProcess）

- 实测 Electron 版本：`43.9.1`
- 压测负载：5,000 行大 Diff 计算 × 3 + 200 帧高频事件推送 + 5 次持续刷屏 `bash` 子进程实时 Abort + 工作进程致命崩溃后重启恢复 JSONL 并切至 `deepseek-v4.1`

| 运行模式 | 主进程事件循环最大阻塞(ms) | 主进程 P95 阻塞(ms) | 大 Diff 计算均值(ms) | Abort 平均响应(ms) | Abort P95(ms) | 工作崩溃后主窗口存活 | 崩溃重启+JSONL恢复切换耗时(ms) | 恢复切模型 HTTP 200 |
|---|---:|---:|---:|---:|---:|---|---:|---|
| `in-main` | 23.61 | 23.61 | 17.86 | 1.7 | 2.73 | NO | - | - |
| `utility-process` | 1.24 | 1.24 | 15.18 | 1.26 | 1.41 | YES | 110.32 | PASS (`deepseek-v4.1`) |
