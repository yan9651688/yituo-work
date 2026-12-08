<div align="center">
  <img src="./build/icon.png" width="76" height="76" alt="Yituo·Work Logo" />
  <h1>Yituo·Work (易拓·Work)</h1>
  <p><strong>A Radically Minimalist Open-Source Harness Agent Desktop Workbench</strong></p>
  <p>4 Atomic Tools · Heterogeneous Multi-Token Brain Router · Cross-Provider Handoff · Local-First JSONL · MIT</p>

  <p>
    <a href="./README.md">简体中文</a> ·
    <a href="#minimalist-design-philosophy">Philosophy</a> ·
    <a href="#v11-heterogeneous-brain-router">v1.1 Brain Router</a> ·
    <a href="#quick-start">Quick Start</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v1.1.0-18181b?style=flat-square" alt="Version" />
    <img src="https://img.shields.io/badge/license-MIT-0b7a5e?style=flat-square" alt="MIT License" />
    <img src="https://img.shields.io/badge/app.asar-~5.0_MB-2451c7?style=flat-square" alt="Bundle Size" />
    <img src="https://img.shields.io/badge/BYOK-OpenAI_%7C_Anthropic_%7C_DeepSeek-52525b?style=flat-square" alt="BYOK" />
  </p>
</div>

<br />

<p align="center">
  <img src="./docs/assets/workbench-brain-routing.png" alt="Yituo·Work v1.1 Workbench" width="100%" />
</p>

---

## Minimalist Design Philosophy

> **Less, but better.** Keep complexity inside the harness, and calm clarity on the screen.

1. **Four Orthogonal Primitives**: Only `read`, `write`, `edit`, and `bash` in the core loop—minimizing prompt overhead and maximizing tool reliability.
2. **Headless Core / Thin Shell**: [`packages/core`](./packages/core/src/index.ts) has zero Electron or DOM dependencies. The desktop app isolates the agent loop inside an Electron `utilityProcess` with ~**5.0 MB** `app.asar` and zero native `.node`/`.wasm` bindings.
3. **Local-First Tree JSONL**: Sessions live on your disk as append-only tree JSONL v3 with crash recovery, in-place branching, and client-side structured compaction (collapsible archived turns + inspectable summaries).
4. **Progressive Disclosure (`SKILL.md`)**: Ships curated **Pstack (MIT)** workflows and popular Skills via open `SKILL.md` manifests—only metadata stays resident; full instructions load per turn on `/` command invocation or transparent keyword match.
5. **Calm Technology**: Borderless ghost controls, zero modal spam, tactile feedback on every state transition, and live pre-turn cost estimation.

### Explicit Non-Goals

- No bloated all-in-one IDE packed with dozens of opaque tools.
- No stuffing full plugin prompts into the global system prompt on every turn.
- No single-vendor lock-in: bring your own OpenAI, Anthropic, DeepSeek, or compatible API keys (**BYOK**) right from the login screen.

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/architecture-light.png" />
    <img src="./docs/assets/architecture-light.png" alt="Yituo·Work Architecture" width="100%" />
  </picture>
</p>

---

## v1.1 Heterogeneous Brain Router

Using a frontier reasoning model as a per-turn dispatcher causes **router tax inversion** and breaks prompt cache affinity. Yituo·Work v1.1 separates the **Control Plane (Brain / Architect)** from the **Data Plane (Worker / Editor)** across your multi-token pool ([`packages/core/src/router.ts`](./packages/core/src/router.ts)):

- **Automatic Pool Topology**: Ranks available models across all configured tokens by capability and effective discounted pricing (`model_ratio × group_ratio`) into **Brain**, **Worker**, and **Fast Dispatcher** (with manual override in Settings).
- **Prompt Cache Affinity**: Computes warm-cache stay cost vs. cold-cache transfer tax before switching models on deep conversations.
- **Architect-Editor Handoff + L2 Escalation**: Complex multi-file tasks run 1 compact Brain planning turn (≤400 tokens) and delegate tool-heavy execution to the Worker, automatically escalating back to the Brain on repeated tool failures.
- **Token Circuit Breaker**: Automatically cools down rate-limited or depleted tokens and fails over seamlessly.

### E6 Benchmark Results (`bun run exp:e6`, 20 tiered tasks)

| Strategy | Total Cost (20 tasks) | Savings vs. All-Brain | Router Tax Share |
|---|---:|---:|---:|
| Baseline A: All-Brain (`claude-fable-5`) | `$3.8064` | — | 0% |
| Baseline B: Frontier model as per-turn router | `$2.2822` | 40.0% | 20.47% |
| Strategy C: Cache-aware + fast classifier | `$2.0359` | 46.5% | 0.04% |
| **Strategy D: Brain 1-turn Architect + Worker execution** | **`$0.4540`** | **88.1%** | **0.18%** |

---

## Quick Start

Requires [Bun](https://bun.sh/) `>= 1.2`.

```bash
git clone https://github.com/yan9651688/yituo-work.git
cd yituo-work
bun install
bun run dev
```

On the welcome screen, click **Use your own API key (BYOK)** to connect OpenAI, Anthropic, DeepSeek, or any compatible endpoint directly.

```bash
bun run typecheck   # Strict TypeScript check
bun run test        # 43 Vitest unit & contract tests
bun run exp:e6      # Reproduce the E6 routing benchmark
bun run dist:mac    # Package macOS Apple Silicon (.dmg / .zip)
bun run dist:win    # Package Windows x64 (.exe)
```

---

## License & Acknowledgments

Released under the **[MIT License](./LICENSE)**. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and [CONTRIBUTING.md](./CONTRIBUTING.md).
