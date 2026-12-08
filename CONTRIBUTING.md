# 参与贡献（Contributing）

感谢关注 **易拓·Work（Yituo·Work）**。这是一个以**极简主义（Minimalism）**为第一原则的开源 Harness Agent 桌面工作台。

## 我们的极简守则（Explicit Non-Goals）

在提交 Feature PR 前，请先核对以下硬边界：

1. **不膨胀原子工具面**：核心保持 `read` / `write` / `edit` / `bash` 四把正交原子工具，不把几十个专用黑盒工具塞进主循环。
2. **不污染全局 System Prompt**：所有插件与 Skill 必须走标准 `SKILL.md` 的渐进式披露（Progressive Disclosure），仅在当轮按需注入。
3. **不引入重型原生编译依赖**：保持纯 TypeScript/JS 构建，零 `.node`/`.wasm` 打包负担，`app.asar` 维持轻量化（约 5 MB）。
4. **不在界面堆砌营销文案与框套框**：控件能自解释就不写说明段落，状态变化遵循 Calm Technology（有来有去、克制不打扰）。
5. **不锁死单一云厂商**：内核与多令牌路由必须保持 Provider-Agnostic，兼容易拓一键登录与 BYOK 自有密钥。

## 开发与校验

```bash
bun install
bun run typecheck   # TypeScript 全仓零报错
bun run test        # Vitest 单元与契约测试
bun run exp:e6      # 异构多令牌智能路由定量对照实验
bun run dev         # 启动桌面开发环境
```

所有 PR 需确保 GitHub Actions CI（`typecheck` + `test`）全绿，并附上最小必要修改说明与测试验证结果。
