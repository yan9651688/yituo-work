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
bun install --frozen-lockfile
bun run typecheck   # TypeScript 全仓零报错
bun run test        # Vitest 单元与契约测试
bun run exp:e6      # 按参考价模拟路由成本
bun run exp:e7      # 对照长日志与普通任务
bun run exp:e8      # 核对直答、委派、验收和摘要
bun run dev         # 启动桌面开发环境
```

提交前请运行类型检查、单元测试和 E6 至 E8 本地实验。E6 会更新费用模拟报告，结果变化时请解释原因并提交报告。涉及界面或会话恢复时，请在隔离工作区运行 `bun run test:e2e`。

E9 会产生实际费用，默认关闭，详见[实测记录](./docs/live-validation.md)。敏感信息和原始请求不得进入仓库或 CI。

## 验证 macOS 应用

在 Actions 手动运行 [Verify macOS app](./.github/workflows/verify-macos.yml)。选 `build` 从所选提交生成 arm64 应用。验证公开下载时选 `dmg` 或 `zip`，填入发版构建中对应文件的 SHA-256。工作流按 `package.json` 的版本下载，校验通过后才挂载映像或解压。三种方式都要核对应用版本、架构和签名完整性，再用合成数据运行桌面测试。此处仅检查包内签名，不代表通过 Apple 公证。

## 验证 Windows 发布包

在 Actions 手动运行 [Verify Windows installer](./.github/workflows/verify-windows.yml)。选择目标版本的代码分支。选 `build` 时从当前源码制作安装程序。选 `exe` 时填入发版构建的 EXE SHA-256。工作流从 `package.json` 读取版本，下载对应的 GitHub 安装包。校验不一致会在安装前停止。

一次运行会在临时 Windows 环境中安装、启动并卸载应用。桌面用例只使用合成数据和本地模拟服务，覆盖冷启动、同名连接、交接、记忆和长会话。截图保留七天。静默安装不覆盖用户点击安装向导时的系统提示。

## 检查长会话

[滚动测试](./tests/e2e/scroll.ts)在同一窗口先往返滚动，再停在底部。两段分别预热 24 个动画帧间隔，再记录 120 个。核对滚动范围、底部位置和横向溢出。比较两段的中位数、第 95 百分位、最大值和超过 50 毫秒的次数。托管机负载会变化，不能凭一次长间隔断定原因。

## 检查升级

两个打包验收流程都可勾选 `upgrade`，额外运行一次[会话接续测试](./tests/e2e/continuity.spec.ts)。选择 `baseline` 指定 1.2.2 或 1.2.1。工作流先按固定的 SHA-256 核对旧版安装包。Mac 用独立的托管环境从 ZIP 取出旧版，在临时目录的相同路径更换应用。Windows 解开旧安装程序中的应用文件，再用已安装的新版读取旧数据。

旧版保存本地模拟服务的测试连接，并在独立目录创建对话和记忆。核对版本、保存文件、用量与记忆开关后，新版需用原连接发出下一条模拟请求，再检查归档恢复。模拟服务会拒绝不匹配的连接。

Mac 使用不同临时签名时，系统可能等待授权。没有授权的托管环境会记录当前窗口、重新加载后的提示、对不安全操作的拦截和文件比对，随后结束独立测试进程。此时升级用例仍报失败。相同签名下的旧格式读写另有单独的[兼容性测试](./tests/e2e/packaged.spec.ts)。

本地复跑时，将 `YITUO_WORK_UPGRADE_VERSION` 设为旧版本号，默认 1.2.2。将 `YITUO_WORK_UPGRADE_FROM` 设为旧版的可执行文件绝对路径，`YITUO_WORK_CONTINUITY_EXE` 设为当前打包可执行文件绝对路径，再运行 `node node_modules/playwright/cli.js test tests/e2e/continuity.spec.ts --output=test-results/upgrade`。请使用隔离测试账号。此流程验证同一系统账号下的应用数据升级，不覆盖跨设备迁移或安装向导。

## 更新架构图

运行路径、工具权限或持久化行为变化时，请同步更新[架构说明](./docs/architecture.md)和[架构数据](./design/architecture.json)。节点源码链接应固定到实现所在的提交。运行 `bun design/render-architecture.tsx` 生成中英文浅色和深色图，并检查标签及连线。交互版沿用同一份数据。

`bun run test` 会检查当前版本的下载链接、图标题、说明中的源码提交和节点引用的行号范围。主图从桌面工作台出发，沿箭头必须能走到所有节点。分支视图中的节点也必须相连。[读图示例](./docs/architecture.md#按路径读图)中的步骤要按方向覆盖图中所有箭头。发布前在离线包里逐条操作，核对节点顺序和源码内容。
