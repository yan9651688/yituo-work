<div align="center">
  <img src="./build/icon.png" width="76" height="76" alt="Yituo·Work" />
  <h1>Yituo·Work</h1>
  <p>Switch models, edit files and check results in one conversation.</p>
  <p><a href="./README.md">简体中文</a> · <a href="#routing">Routing</a> · <a href="#memory">Memory</a> · <a href="#development">Development</a></p>
</div>

![An empty conversation](./docs/assets/work-start.png)

## Start a task

Open a workspace and type your task. The three shortcuts fill in a draft for review. Use `/` to select a command or skill. Only the skills invoked for this turn contribute their instructions.

| Tool | Purpose |
| --- | --- |
| `read` | Read images, text or a directory. Use `.` for the current directory. A trailing `/` marks a directory and `@` a symbolic link. Text and listings default to 400 lines or 12 KiB per page. |
| `write` | Create or replace a file. An explicit empty string writes an empty file. |
| `edit` | Replace a matching fragment. Missing or ambiguous matches stop the edit. |
| `bash` | Run a local command. Long output returns a tail and a log path. Commands can be interrupted. |

Start a task with `Read-only:` or `只读：` to restrict it to `read`. The composer shows a read-only badge. The restriction stays in effect when switching models or resuming that task. New tasks have their own scope.

Paged reads use the current file without making a full snapshot. New page markers detect changes in file identity or metadata and ask the model to restart from line one. Older records or changes that leave those fields intact can go undetected.

New installations ask before file changes and shell commands. Existing approval preferences carry over. Commands run with the local user's permissions. Check the command and file paths before approving. Fully automatic mode skips approval.

## Routing

Sign in with Yituo or bring your own API endpoint and key. Select a mode in the model menu. Automatic routing may send content to different connected providers.

| Mode | How it works |
| --- | --- |
| Manual | Use the selected model and connection. Manual history compression uses the same connection when available. |
| Automatic | Simple questions and routine tasks go directly to a model. Complex work may start with planning. Some ambiguous long prompts get one classification call. |
| Lead model | When another capable model is available, the lead can keep a task or delegate it. Short questions and image requests have direct paths. |

Work compares estimated direct cost with planning and execution together. The lead can keep a task when no affordable worker is available. Image tasks prioritize vision support.

Direct execution usually takes fewer calls. Planning, verification and compression can consume extra tokens. See the [local comparison](./docs/request-budget.md) and [live tests](./docs/live-validation.md).

A delegation sets a plan, tool access, a verification requirement and a turn limit. A read-only delegate receives only `read`. The lead can take over when the delegate exhausts its budget, fails a request, has two consecutive rounds of failed tools, or lacks evidence. When possible, Work reserves two turns for the lead to check and reply. The client enforces approvals. Test evidence uses recognized test commands and their exit status. It cannot establish test coverage.

Expand any usage row for input, output, cache hits and a per-request breakdown. Input includes cached tokens. Preflight prices are estimates. A reference label indicates fallback rates. Asking for a refined estimate sends a separate request to the helper named on that button.

![Read-only delegation and usage on the local test gateway](./docs/assets/work-delegation.png)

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

![Packaged app showing a model switch and restored memory with synthetic inventory data](./docs/assets/work-memory.png)

Conversations, attachments and memory live in local app data. Relevant context is sent to the selected provider. Deleting or pausing memory leaves conversation history intact and cannot retract prior requests. Keep secrets out of conversations and memory.

If the memory file is unreadable, Work keeps the original file and stops using it. You can still edit the current goal.

## Development

Install [Bun](https://bun.sh/). Desktop tests also require Node.js and a graphical session.

```sh
bun install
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

The [TypeScript core](./packages/core/src/index.ts) also runs independently. This [local example](./experiments/e8-routing-overhead.ts) creates sessions, runs tasks and checks receipts. Electron keeps model requests, tools and session writes in a dedicated worker process. The main process manages project indexes and connections. The renderer accesses the workbench through the preload interface.

## License & acknowledgments

Released under the [MIT License](./LICENSE). See [third-party notices](./THIRD_PARTY_NOTICES.md) and the [contribution guide](./CONTRIBUTING.md).
