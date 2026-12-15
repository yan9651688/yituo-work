<div align="center">
  <img src="./build/icon.png" width="76" height="76" alt="Yituo·Work" />
  <h1>Yituo·Work</h1>
  <p>Switch models. Keep working in the same conversation.</p>
  <p><a href="https://github.com/yan9651688/yituo-work/releases/latest">Download</a> · <a href="#architecture">Architecture</a> · <a href="./docs/live-validation.md">Live tests</a> · <a href="./README.md">简体中文</a></p>
</div>

DeepSeek read 42 units from a stock sheet. We switched to Claude and asked it to add eight units and include the warehouse code. Claude used the previous result and project memory to answer **50/QH98** without reopening the file.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/work-handoff-dark.png" />
  <img src="./docs/assets/work-handoff.png" alt="DeepSeek reads 42 and Claude calculates the new stock level in the same thread" />
</picture>

This example used the 1.2.2 desktop development build with live models and synthetic inventory data. Work keeps the original conversation locally and sends context to the selected provider. You can continue in the same thread or edit a handoff draft before starting another.

## Install

[Mac · Apple silicon](https://github.com/yan9651688/yituo-work/releases/download/v1.2.3/YituoWork-1.2.3-mac-arm64.dmg) · [Windows · x64](https://github.com/yan9651688/yituo-work/releases/download/v1.2.3/YituoWork-1.2.3-win-x64.exe) · [ZIP and SHA-256 checksums](https://github.com/yan9651688/yituo-work/releases/tag/v1.2.3)

The Mac build requires Apple silicon and macOS 12 or later. It has an ad hoc signature and lacks Apple notarization. The Windows installer is unsigned. [Check the SHA-256 digest](./docs/installation.md) before opening either file. Sign in to Yituo or connect your own provider. Model calls may incur charges.

**Work 1.2.3 respects your choice of provider.** Say two connections offer Claude. If the one you picked times out while loading its model list at startup, Work pauses sending. Choose another connection or refresh the list when yours is back. Your draft stays in place.

Before upgrading on Mac, back up your data and keep the previous installer. Check for a system prompt if Work is waiting to read a saved connection. We could not confirm automatic access to the previous profile across different ad hoc signatures. [See the upgrade results](./docs/installation.md#旧版已保存连接).

## Start a task

Open a workspace and type your task. The three shortcuts fill in a draft for review. Use `/` to select a command or skill. Only the skills invoked for this turn contribute their instructions.

| Tool | Purpose |
| --- | --- |
| `read` | Read images, text or a directory. Use `.` for the current directory. A trailing `/` marks a directory and `@` a symbolic link. Text and listings default to 400 lines or 12 KiB per page. |
| `write` | Create or replace a file. An explicit empty string writes an empty file. |
| `edit` | Replace a matching fragment. Missing or ambiguous matches stop the edit. |
| `bash` | Run a local command. Long output returns a tail and a log path. Commands can be interrupted. |

Start a task with `Read-only:` or `只读：` to restrict it to `read`. To work only from existing context, add the sentence `Do not use tools.` Work leaves tool definitions and the automatic workspace path out of planning and answer requests. It blocks tool calls locally. Paths in your messages, history or relevant memories may still reach your provider. Use these exact phrases. Other wording may go unrecognized. Restrictions survive model switches and interruptions. A new task gets its own scope.

Paged reads use the current file without making a full snapshot. New page markers detect changes in file identity or metadata and ask the model to restart from line one. Older records or changes that leave those fields intact can go undetected.

New installations ask before writes, edits and shell commands. Existing approval preferences carry over. File tools ask separately for access outside the workspace. Fully automatic mode skips approvals. Shell commands run with your account privileges and without a command sandbox. Check each command and its target paths before approving.

The desktop app cannot tighten tool access mid-task. To switch to read-only mode, stop the task, check what changed, then start a new request with `Read-only:`. Stopping leaves completed actions in place. A model may propose the same command again.

## Routing

Sign in with Yituo or bring your own API endpoint and key. Select a mode in the model menu. Automatic routing may send content to different connected providers.

| Mode | How it works |
| --- | --- |
| Manual | Use the selected model and connection. Manual history compression uses the same connection when available. |
| Automatic | Simple questions and routine tasks go directly to a model. Complex work may start with planning. Some ambiguous long prompts get one classification call. |
| Lead model | When another capable model is available, the lead can keep a task or delegate it. Short questions and image requests have direct paths. |

Work compares estimated direct cost with planning and execution together. The lead can keep a task when no affordable worker is available. Image tasks prioritize vision support.

You can pin the lead and helper to specific connections even when both offer the same model. Automatic execution gives the lead's choice priority for that model. A refined estimate or a user-initiated summary in automatic mode uses the helper setting separately. If you remove a pinned connection, settings prompt you to choose again.

[Live tests on 1.2.2](./docs/live-validation.md) passed all 23 standard scenarios with Claude as the starting model, plus three rounds of four focused checks. On all three explicit delegation requests, Claude planned and Astra answered with the current project code. Neither request carried tool definitions, the automatic workspace path or the other project’s code.

### Where the savings come from

| Task | Original input | Reduced input | Measurement |
| --- | ---: | ---: | --- |
| Read the same table twice and send one full copy | 3,400 | 2,128 | Matching answers from Sonnet 4.6 on 1.2.2 |
| Fix code and run tests | 5,720 | 4,394 | Local simulation on 1.1.0 and 1.2.2, median of five runs |
| Same task after a 400-line log | 40,441 | 5,959 | Same local simulation |

The first row compares one pair of requests with two preloaded read results and explicit prompt caching disabled. Sonnet used 37.4% fewer input tokens. Astra used 16.2% fewer on the [same fixture in 1.2.1](./docs/live-validation-1.2.1.md). The other rows use fixed replies and estimate tokens in complete request bodies.

Planning and compression add calls. In a small test task, delegation added 305 estimated input tokens. Actual charges depend on prices, caching and output. [Local comparison](./docs/request-budget.md) · [Live results](./docs/live-validation.md)

### Checking the work

A delegation sets a plan, tool access, a verification requirement and a turn limit. A read-only delegate receives only `read`. The lead can take over when the delegate exhausts its budget, fails a request, has two consecutive rounds of failed tools, or lacks evidence. When possible, Work reserves two turns for the lead to check and reply. The client enforces approvals. Test evidence uses recognized test commands and their exit status. It cannot establish test coverage.

Expand any usage row for input, output, cache hits and a per-request breakdown. Input includes uncached tokens, cache reads and cache writes. Reported usage can vary substantially even for requests of similar size. Preflight prices are estimates. A reference label indicates fallback rates. Asking for a refined estimate sends a separate request to the helper named on that button.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/work-delegation-dark.png" />
  <img src="./docs/assets/work-delegation.png" alt="Read-only delegation and usage on the local test gateway" />
</picture>

The usage figures in this screenshot come from a local mock gateway.

## Resume a conversation

The app stores model selections by conversation. Drafts, attachment selections and selected skills survive switching conversations within one app session. Stop during planning, approval or execution, switch models and continue. The client does not automatically replay tool calls. Check the state of any interrupted command before repeating it.

During a task, repeated successful reads of identical long text at the same file offset send the first copy and short references for repeats. This applies from 1,024 characters. The local JSONL log retains the original history. Model requests can use excerpts of large past tool results, file paths and outcome summaries. Protocol adapters pair tool calls and results, remove incompatible reasoning blocks and describe images for text-only models.

When a model returns an empty response during execution, Work retries at most once. The retry may be billed. You can resume or change models if it fails again.

Search longer lists by title, model or workspace. Restore an archived conversation to reopen it. Moving an archive to the system trash requires confirmation and includes attachments and tool logs. Saved long-term memories remain separate.

If the conversation index is damaged, Work keeps a copy, recovers readable nonempty conversations into the archive, pauses memory and restores approval prompts. Check model choices and preferences after recovery. Records with a damaged header may need separate attention.

## Memory

The memory panel shows the current goal, constraints, changed files and open questions. Edit the goal and next step, then copy a handoff or create a draft in the same workspace. Review the draft before sending. Unsaved drafts last until the app closes. Work counts omitted entries such as tool errors, external file paths and detected secrets. The new conversation follows the current memory settings.

Long-term items belong either to one workspace or to all workspaces. Duplicate checks within a scope normalize Unicode and whitespace and preserve case.

- New users review proposed memories before use. Automatic mode stores eligible preferences and conventions directly.
- Pausing stops automatic collection and injection of long-term items. Stored items remain manageable.
- Add, search, edit, approve, inspect the source or remove an item. Undo remains available for 30 seconds within the same worker process.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/work-memory-dark.png" />
  <img src="./docs/assets/work-memory.png" alt="Global preferences and warehouse codes scoped to this project" />
</picture>

Conversations, attachments and memory live in local app data. Relevant context is sent to the selected provider. Deleting or pausing memory leaves conversation history intact and cannot retract prior requests. Keep secrets out of conversations and memory.

If the memory file is unreadable, Work keeps the original file and stops using it. You can still edit the current goal.

## Architecture

The main process manages projects and connections. If saved connections cannot be read, you can retry or confirm a local backup before signing in again. A dedicated worker records conversations, builds requests and runs tools. Work checks permissions locally before acting on a model's tool call.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-en-dark.png" />
  <img src="./docs/assets/architecture-en-light.png" alt="From Electron to an isolated engine, with separate paths for local state, approved tools and remote requests" />
</picture>

[Code walkthrough](./docs/architecture.md) · [Five paths through the diagram](./docs/architecture.md#按路径读图) · [Interactive architecture in Chinese](https://github.com/yan9651688/yituo-work/releases/download/v1.2.3/Work-1.2.3-architecture.zip)

## Development

Install [Bun](https://bun.sh/). Desktop tests also require Node.js and a graphical session.

```sh
bun install --frozen-lockfile
bun run dev
```

| Command | Purpose |
| --- | --- |
| `bun run typecheck` | Check TypeScript for the desktop app and core |
| `bun run test` | Run unit and protocol tests |
| `bun run build` | Build the desktop app |
| `bun run test:e2e` | Run Electron scenarios with a local gateway. The packaged macOS test needs an existing build. |
| `bun run exp:e7` | Compare whole-task request counts, payload sizes and token estimates. See [methodology](./docs/request-budget.md). |
| `bun run exp:e8` | Measure direct answers, delegation, takeover, resumed checks and compression separately. See [routing overhead](./docs/request-budget.md#调度开销). |
| `bun run exp:e9` | Opt-in paid tests with synthetic fixtures and dedicated keys. See [requirements](./docs/live-validation.md#复跑). |
| `bun run dist:mac` | Build the Apple Silicon app, DMG and ZIP |
| `bun run dist:win` | Build the Windows x64 installer |
| `bun run release:manifest` | Generate the manifest and installer hashes after both builds |

The [TypeScript core](./packages/core/src/index.ts) also runs independently. This [local example](./experiments/e8-routing-overhead.ts) creates sessions, runs tasks and checks receipts.

## License & acknowledgments

Released under the [MIT License](./LICENSE). See [third-party notices](./THIRD_PARTY_NOTICES.md) and the [contribution guide](./CONTRIBUTING.md).
