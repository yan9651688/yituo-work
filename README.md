<div align="center">
  <img src="./build/icon.png" width="76" height="76" alt="易拓·Work Logo" />
  <h1>易拓·Work（Yituo·Work）</h1>
  <p><strong>极简自研 Harness Agent 桌面工作台</strong></p>
  <p>4 原子工具 · 异构多令牌大脑路由 · 跨 Codex / Claude / DeepSeek 无损接力 · 本地树状 JSONL · MIT 开源</p>

  <p>
    <a href="./README_EN.md">English</a> ·
    <a href="#极简设计哲学">设计哲学</a> ·
    <a href="#v11-异构多令牌大脑与智能路由">v1.1 智能大脑路由</a> ·
    <a href="#界面与特性一览">实机截图</a> ·
    <a href="#3-分钟源码启动">快速开始</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v1.1.0-18181b?style=flat-square" alt="Version" />
    <img src="https://img.shields.io/badge/license-MIT-0b7a5e?style=flat-square" alt="MIT License" />
    <img src="https://img.shields.io/badge/app.asar-~5.0_MB-2451c7?style=flat-square" alt="Bundle Size" />
    <img src="https://img.shields.io/badge/core-Headless_TS-3178c6?style=flat-square" alt="Headless Core" />
    <img src="https://img.shields.io/badge/BYOK-OpenAI_%7C_Anthropic_%7C_DeepSeek-52525b?style=flat-square" alt="BYOK" />
  </p>
</div>

<br />

<p align="center">
  <img src="./docs/assets/workbench-brain-routing.png" alt="易拓·Work v1.1 主界面：大脑定盘协作、方案 A 压缩、/sharpen 与实时 Diff" width="100%" />
</p>

---

## 极简设计哲学

> **Less, but better.** 复杂性留在内核里，克制与秩序留给屏幕。

当前许多 AI 编码工具越做越重：常驻上万 token 的系统提示词、几十个黑盒工具、臃肿的框套框界面与难以追踪的账单。**易拓·Work** 反其道而行，围绕 **Minimalist Agent Harness（极简代理脚手架）** 做了五项可验证的工程克制：

1. **4 把正交原子工具（Orthogonal Primitives）**
   只保留 `read`、`write`、`edit`、`bash` 四个原子工具。最小工具面换来极低的上下文占用、更稳的工具调用准确率与清晰可审阅的 Diff。
2. **无头内核与薄壳分离（Headless Core / Thin Shell）**
   [`packages/core`](./packages/core/src/index.ts) 零 Electron、零 DOM 依赖；桌面端将内核完全隔离在独立的 Electron `utilityProcess` 中运行，工作进程崩溃也能从本地日志毫秒无损恢复。打包后 `app.asar` 仅约 **5.0 MB**（零 `.node` / `.wasm` 原生编译包袱）。
3. **本地优先与树状 JSONL（Local-First Append-Only Log）**
   所有会话以 append-only 树状 JSONL v3 存在用户本机，支持原地分叉、崩溃容错与**纯客户端结构化压缩（方案 A）**——数据归你所有，永不锁死任何单一模型或云端。
4. **渐进式披露（Progressive Disclosure）**
   内置精选 **Pstack（MIT）10 大高频工程命令** 与 **6 个热门中文 Skill**，均遵循开放 `SKILL.md` 规范：平时仅加载极轻元数据索引，**只有当你用 `/` 调用或自然输入命中关键词时，才按需单轮注入正文**，绝不污染全局系统提示词。
5. **静默克制交互（Calm Technology）**
   全面零边框幽灵控件、空态自动收起右栏、按下去有回应、耗时过程有来有去、绝不弹废话窗打断心流。

### Explicit Non-Goals（我们刻意不做）

- ❌ 不做塞满 50 个按钮与营销副标题的重型全能 IDE；
- ❌ 不把所有插件/Skill 全文常驻进 System Prompt 白烧用户 Token；
- ❌ 不锁死单一模型厂商或闭源网关（支持易拓一键授权，也原生支持 **BYOK** 自带任意 OpenAI / Anthropic / DeepSeek / 本地兼容 API Key）。

---

## 四层原生架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/architecture-light.png" />
    <img src="./docs/assets/architecture-light.png" alt="易拓·Work 四层原生架构图" width="100%" />
  </picture>
</p>

---

## v1.1 异构多令牌「大脑-执行者」智能路由

很多开发者手里同时有好几把不同厂商或不同折扣倍率的 API 令牌（如 Claude / Codex / DeepSeek / 国模 / 本地模型）。如果每次简单提问都叫最贵的顶级模型做“前置派单”，**路由税本身就比干活贵几十倍**，还容易击穿 Prompt Cache 倒赔钱。

**易拓·Work v1.1** 采用 **Control Plane / Data Plane 分离** 的异构多令牌大脑架构（[`packages/core/src/router.ts`](./packages/core/src/router.ts)）：

```mermaid
flowchart LR
  U["用户输入 + 上下文 + 附件"] --> L0["L0 确定性护栏 (0ms / $0)\n视觉约束 · 重型命令 · 热缓存亲和"]
  L0 -->|命中规则| Exec
  L0 -->|中间灰区| L1["L1 反射分流器 (<$0.00005)\n池中最便宜快模评估复杂度与思考档位"]
  L1 -->|简单/常规| Exec["Data Plane 主力执行\nWorker 模型 + 4 原子工具"]
  L1 -->|跨文件复杂任务| Brain["Control Plane 规划大脑 (Brain)\n1 轮极简定盘 (≤400 tokens 蓝图)"]
  Brain -->|注入 architect_plan| Exec
  Exec -->|连续工具报错| Escalate["L2 级联升档\n自动携带工作记忆交由大脑兜底"]
  CB["令牌级 Circuit Breaker\n429 / 欠费自动熔断切备用令牌"] -.-> Exec
```

- **自动从多令牌池推选三角色**：结合能力评分与实时折后单价（`model_ratio × group_ratio`），自动识别 **规划大脑（Brain）**、**执行主力（Worker）** 与 **反射分流（Fast Dispatcher）**，也支持在设置中一键指定你偏好的大脑模型。
- **Prompt Cache Affinity（热缓存亲和）**：深上下文小追问先算“热缓存留在原模型”与“冷缓存切模型重传”的总账，绝不为省单价反赔重传税。
- **E6 定量对照实验实测（[`experiments/e6-smart-routing.ts`](./experiments/e6-smart-routing.ts)）**
  在 20 条覆盖简单问答、30k 热缓存追问、单文件修 Bug、看图排查与跨文件重构的混合任务基准上：

| 路由策略 | 20 条任务总成本 | 相对全程顶级模型节省 | 路由税占比 | 30k 同档热缓存保护 |
|---|---:|---:|---:|:---:|
| Baseline A：全程锁死顶级大脑（`claude-fable-5`） | `$3.8064` | — | 0% | — |
| Baseline B：每轮先请顶级大脑当派单路由器 | `$2.2822` | 40.0% | **20.47%** | ❌ |
| Strategy C：v1.1 缓存感知 + 便宜快模分流 | `$2.0359` | 46.5% | 0.04% | ✅ |
| **Strategy D：v1.1 大脑 1 轮极简定盘 → 执行模型落地** | **`$0.4540`** | **88.1%** | **0.18%** | ✅ |

---

## 界面与特性一览

<table>
  <tr>
    <td width="50%">
      <strong>类 Antigravity <code>/</code> 命令面板（内置 Pstack）</strong><br />
      键入 <code>/</code> 即时浮出命令菜单，每条命令附一行中文解释与来源标签，支持键盘导航、中英模糊搜索与 IME 零冲突。
      <br /><br />
      <img src="./docs/assets/slash-pstack-menu.png" alt="/ 命令面板" />
    </td>
    <td width="50%">
      <strong>热门 Skill 关键词自动触发 + 成本联动</strong><br />
      自然输入命中“帮我审查 / 排查报错 / 补单测”等关键词时自动点亮高亮芯片并标明触发词，点 <code>×</code> 一键取消，底部预估费用实时重算。
      <br /><br />
      <img src="./docs/assets/skill-keyword-trigger.png" alt="Skill 关键词触发高亮芯片" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>上下文压缩（方案 A）：过程可见、归档可展开</strong><br />
      按压微缩触感 + 流式压缩过程卡（支持取消）+ 落定后早期消息自动折入归档条，检查点直接呈现压前 → 压后 token 差值与结构化摘要。
      <br /><br />
      <img src="./docs/assets/compaction-plan-a.png" alt="方案 A 上下文压缩" />
    </td>
    <td width="50%">
      <strong>多令牌智能大脑配置 + BYOK 扩展池</strong><br />
      支持易拓一键授权与 OpenAI / Anthropic / DeepSeek / 自定义兼容网关混搭接入，自动识别大脑 / 执行 / 分流拓扑。
      <br /><br />
      <img src="./docs/assets/brain-router-settings.png" alt="多令牌智能大脑设置" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>原生 Markdown 与语法高亮代码块</strong><br />
      零 <code>dangerouslySetInnerHTML</code> 纯 React AST 流式渲染器，内置多语言轻量语法着色与一键复制反馈，深浅双色同样清晰。
      <br /><br />
      <img src="./docs/assets/markdown-codeblock.png" alt="Markdown 语法高亮代码块" />
    </td>
    <td width="50%">
      <strong>110 只原创状态机桌面宠 + 深色极简工作台</strong><br />
      外置 <code>extraResources/pets</code>（零 <code>app.asar</code> 体积膨胀），联动思考/完成/压缩/切模型状态轻回应，设置页懒加载 60fps 流畅浏览。
      <br /><br />
      <img src="./docs/assets/pets-gallery.png" alt="110 只原创桌宠画廊" />
    </td>
  </tr>
</table>

<p align="center">
  <img src="./docs/assets/workbench-dark.png" alt="易拓·Work 深色主题三栏工作台" width="100%" />
</p>

---

## 3 分钟源码启动

环境要求：[Bun](https://bun.sh/) `>= 1.2`（或 Node.js `>= 22`）。

```bash
git clone https://github.com/yan9651688/yituo-work.git
cd yituo-work
bun install

# 启动桌面开发模式（支持易拓账号一键登录，或点击「使用自有 API 密钥（BYOK）」直接接入）
bun run dev
```

### 常用工程命令

```bash
bun run typecheck   # 全仓 TypeScript 严格检查
bun run test        # 运行 43 条 Vitest 单元与契约测试
bun run exp:e6      # 复现 E6 异构多令牌智能路由 20 任务对照实验
bun run dist:mac    # 打包 macOS Apple Silicon (.dmg / .zip)
bun run dist:win    # 打包 Windows x64 (.exe)
bun run test:e2e    # 运行打包版 Electron Playwright 端到端验收
```

### 作为无头内核单独使用（`@yituo-work/core`）

`packages/core` 完全零 Electron/DOM 依赖，可直接嵌入 CLI、自动化脚本或你自己的服务：

```ts
import {
  AgentEngine,
  SessionStore,
  computeModelPoolTopology,
  createFallbackPricingCatalog,
  routeTurnSmart,
} from './packages/core/src'

const session = SessionStore.create('./.sessions/demo.jsonl', process.cwd())
const catalog = createFallbackPricingCatalog()
const topology = computeModelPoolTopology(models, catalog)

const decision = await routeTurnSmart({
  mode: 'auto',
  models,
  catalog,
  history: session.buildProjectedMessages().messages,
  draftText: '重构鉴权模块并补齐边界单测',
  currentModel: topology.brain!,
  currentThinking: 'high',
})

console.log(`路由目标：${decision.targetModel.id}（${decision.reason}）`)
```

---

## 仓库结构

```text
yituo-work/
├── packages/core/          # 零 UI 依赖的无头 Harness 内核（4 工具 / 三协议 / 树状 JSONL / 压缩 / 记忆 / Skill / 大脑路由）
├── src/
│   ├── main/               # Electron 主进程、utilityProcess 工作内核宿主、安全密钥库与本地附件/桌宠/技能服务
│   ├── preload/            # 最小暴露面 contextBridge API
│   ├── shared/             # 跨进程类型与零 Node 依赖的关键词匹配器
│   └── renderer/           # React 19 + Tailwind CSS 4 + Zustand 5 极简桌面渲染层
├── resources/
│   ├── plugins/            # 外置 Pstack（MIT）精选命令与热门中文 Skill（标准 SKILL.md）
│   └── pets/               # 110 只原创像素状态桌宠精灵图（外置打包，零 asar 膨胀）
├── experiments/            # E1–E6 架构对照与路由经济性定量实验脚本
└── tests/e2e/              # 打包版 Electron 全链路 Playwright 端到端测试
```

---

## 开源许可与致谢

- 本项目以 **[MIT License](./LICENSE)** 开源。
- 第三方开源组件与灵感致谢详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)（特别致谢 [`@earendil-works/pi-ai`](https://github.com/badlogic/pi-mono) 与 [`pstack`](https://github.com/cursor/plugins/tree/main/pstack)）。
- 欢迎提交 Issue 与遵循极简边界的 PR，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
