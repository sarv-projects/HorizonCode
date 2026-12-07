# HorizonCode (`hzcode`)

[![CI (gates, container-overlayfs, cross-platform)](https://github.com/sarv-projects/HorizonCode/actions/workflows/ci.yml/badge.svg)](https://github.com/sarv-projects/HorizonCode/actions/workflows/ci.yml)

**A fast, model-agnostic terminal coding agent—with a Rust safety kernel and tamper-evident receipts.**

Build with **Anthropic, OpenAI, Google Gemini, NVIDIA NIM, Ollama, or any OpenAI-compatible endpoint**. Every file edit, shell command, and MCP tool call is policy-checked by a Rust kernel (`deny > lease > ask`) and logged with verifiable receipts—so you can move fast without flying blind.

### Why HorizonCode?
- **Built for flow (Vibecoders & Devs):** Scrollback-native TUI that keeps your terminal history intact, `Shift+Tab` `PLAN ⇄ ACT` toggle, `/rewind` checkpoints, `/fork` session branching, and multimodal `@file.png` / `/image` input.
- **No vendor lock-in:** Switch models mid-session, bring your own keys, or run 100% local with Ollama.
- **Visual inspection & sharing:** Run `hzcode web` for a local Receipt Chain, Diff Review, and Checkpoint Timeline UI, or `hzcode share` to export a self-contained offline HTML replay.
- **Zero-trust guardrails:** A Rust kernel evaluates permissions before effects run and records a hash-chained audit trail. *(Pre-release `v0.1.0` — see [Status and limitations](#status-and-limitations) and [AUDIT.md](./AUDIT.md) for current security scope.)*

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Install](#install)
- [Quickstart](#quickstart)
- [Providers and configuration](#providers-and-configuration)
- [Slash commands](#slash-commands)
- [Permission modes](#permission-modes)
- [Project instructions](#project-instructions)
- [Agent profiles](#agent-profiles)
- [Performance](#performance)
- [Testing and CI](#testing-and-ci)
- [Status and limitations](#status-and-limitations)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Licence](#licence)

## Features

Every item below is in this tree (pull requests #1 to #29, all merged into `main`) and covered by automated tests. Items that are partial, opt-in or off by default say so.

**Safety and evidence**

- **Kernel-admitted actions**: every tool effect that crosses the authority path is authorised by the Rust kernel and settles into a receipt. The Bun tool path is still guarded and receipted, and an untrusted/unverified kernel forces read-only; this is not yet the HLD's kernel-owned execution plane for every effect.
- **Tamper-evident log**: events and receipts (including receipt v2 `postimageRows` with TS↔Rust hash/serialization parity) are hash-chained, verifiable by `log.verify` and `receipt.verify`, and optionally anchored with an HMAC key (`HZ_ANCHOR_KEY`); without that key, someone who can write the files can rewrite the whole chain.
- **Policy file and persistent leases**: `policy.json` rules, one-use leases on ask/grant paths, persistent kernel leases/grants (`leases.json`), a structural deny on the kernel's own state directory, and fail-closed loading of malformed policy.
- **Command allowlist and egress decider (admission only)**: a per-origin network decider and a command allowlist feed the same guard; nothing intercepts traffic or confines a process.
- **Permission modes**: `default`, `plan`, `accept-edits` and `read-only` sit above the guard, a kernel deny always wins, and there is deliberately no bypass mode.
- **Guardian line (advisory)**: approval prompts show a `guardian: flag` line for risky requests; it blocks only when `HORIZON_GUARDIAN=enforce` is set.
- **Per-line shell approval**: the interactive `shell_session` tool admits every complete input line as its own `shell.exec` and shows the line verbatim in the prompt.

**Agent loop**

- **Loop safety rails**: step, token and wall-clock budgets, repeated-tool and loop detection, a mistake tracker, and a corrective for malformed tool calls; each stop is a named exit code.
- **Phase 2B runtime engines**: `PromptCacheForensics` (cache-break diagnosis), dual-path `microCompact` + 3-failure `AutoCompactCircuitBreaker`, provider-anchored `output-budget-fit`, and `StreamingToolExecutor` with Bash-only sibling abort.
- **Parallel tool batches**: calls are classed shared or exclusive and scheduled with per-call leases.
- **Checkpoints and rewind**: file checkpoints after each turn, `/rewind` restores files, and server `session.rewind` rewinds the conversation.
- **Session fork**: `/fork` branches a chat into a new session with lineage, leaving the original untouched.
- **Agent profiles**: `explore`, `plan`, `code` and `review` subagent presets, plus user presets, always bounded by the parent's tools.
- **Crash recovery**: sessions live in SQLite and survive restarts; resume with `--continue` or `--resume <id>`.
- **Cross-process locking**: lockfiles with stale-owner reclaim guard sessions, checkpoints, the change journal and per-file writes.

**Tools** (40 statically registered; `/files` lists them)

- **Edit ladder & Verified Selection**: exact, relative-indent, unicode-fold, three-way, line-patch, and verified-selection (`verified-selection.ts`: boundary-quote check, `±3` line shift absorption, `@@refA-B@@` copy markers, bottom-up multi-edit) matching, each applied only when unique and CRLF-safe, with an optional bounded post-edit LSP diagnostics hook (`HZ_POST_EDIT_LSP`).
- **`apply_patch`**: the patch format GPT-style models emit, routed by model so each model sees one coherent edit tool set.
- **Hashline anchors (opt-in)**: `read` can print `LINE:hash` anchors and `edit` can target them, recovering a unique shift of up to 15 lines.
- **AST tools**: `ast_search` and `ast_edit` use an in-tree structural matcher.
- **Interactive PTY**: `shell_session` runs a long-lived terminal program for the model.
- **Language server loop (default off)**: the `lsp` tool and a diagnostics ledger run only for servers you configure.
- **`tool_search` and `turn.diff`**: rarely used tools are deferred until the model asks for them (with optional static `tools[]` prefix freeze via `HZ_FREEZE_TOOL_PREFIX=1` for prompt-cache stability), and each turn reports a diff of what it changed.
- **Code mode & MCP Code Mode**: a JavaScript subprocess calls tools over a bridge with per-call Guard/Approve/Receipt admission and stderr fencing; MCP Code Mode (`codemode-mcp-fs.ts`, `codemode.ts`) exposes deferred MCP specs discovered via `tool_search` with sanitized `input_examples` JSDoc stubs and supports host-gated `saveVerifiedSkill()`.
- **MCP client, Stateless MCP `2026-07-28` & `PiiVault`**: stdio servers declared in user config only (a workspace file cannot add one), optional stateless HTTP transport (`stateless-http.ts`: `Mcp-Method`/`Mcp-Name`, `ttlMs`/`cacheScope`, deterministic catalog sorting), and reversible `PiiVault` PII redaction (`app/src/core/pii-vault.ts`) wired into `mcp/registry.ts` and `mcp/index.ts`.
- **4-Phase Auto-Dream memory consolidation**: dual-gated (`>=24h` and `>=5` sessions, opt-out `HZ_AUTO_DREAM=0`), lockfile-guarded sleep-time consolidation (`app/src/core/memory/auto-dream.ts`) that normalizes relative dates, prunes dead `git ls-files` paths, applies atomic itemized SQLite `UPSERT`/`SUPERSEDE`/`DELETE` deltas, and caps the startup memory map at `<= 200` lines.
- **Repo map**: a ranked structural map of the repository.
- **Tolerant tool arguments**: malformed tool-call JSON is repaired when the repair is syntax-only and refused for side-effecting tools when the arguments were truncated.
- **Skills and custom commands**: `SKILL.md` folders with resources (plus read-only `~/.claude/skills` and `~/.agents/skills` sources), a built-in `execute-plan` skill for `.hz/plans/` files, and markdown prompt templates as slash commands.
- **Structured compaction**: older turns are summarised with files touched (last operation), commands run (secret-like values masked) and todo changes. `/tokens` can cross-check the rendered compaction summary against the durable `compactions.jsonl` elision ledger.
- **Edit checkpointing**: in a git repo, dirty pre-edit state is committed before a mutation by default (`HZ_GIT_DIRTY_COMMIT_BEFORE_EDIT=0` opts out); a separate lint-fix commit stays opt-in.
- **Batch execution**: `bun run batch --job …` runs a resumable job with a bounded `--concurrency`, one shared spend ceiling, fail-closed terminal states and SIGINT drain; interactive Ctrl-C cancels a busy turn (second Ctrl-C exits).
- **Cache measurement**: a stable-prefix probe reports provider-observed cached tokens; the OpenAI Responses `response.steer` WebSocket wire is implemented with hermetic protocol tests (product opt-in wiring remains).

**Interfaces**

- **Scrollback-native TUI**: a chat bar with streaming output, tool cards, colour ladder, markdown rendering, a single-key bordered approval card (`y`/`n`/`a`, Enter/Esc deny; paste and type-ahead can never approve), bracketed paste, diff gutters, collapsed reasoning (`/think`), Tab completion with ghost text for `/commands` and `@paths`, multimodal image input (`/image <path>` and `@file.png` attachments), first-class `Shift+Tab` `PLAN`⇄`ACT` mode toggle, `/theme`, DEC Mode 2026 synchronized output (`DECRQM` probe, `HORIZON_FULL_REPAINT=1` ConPTY fallback), OSC 7501 program status, explicit Steer (`Enter`) vs. FIFO Queue (`Tab`), `/focus`, `/btw`, `/reconcile`, `Esc+Esc` recovery, and `REDUCED_MOTION`/`NO_COLOR` non-motion state parity; an alt-screen fullscreen mode is available via `--fullscreen` / `--tui-mode fullscreen` (with `[` native scrollback dump).
- **Local web inspector (`hzcode web`)**: localhost `127.0.0.1` read-only web UI for inspecting the Receipt Chain, Diff Review, and Checkpoint Timeline.
- **Offline session replay export (`hzcode share`)**: exports a self-contained offline HTML session replay.
- **Install and config checks**: `hzcode doctor` (diagnose-only), `hzcode config check` (keys the loader ignores) and `hzcode commit` (a commit message drafted from the staged diff, committed through the guarded shell path).
- **Headless mode**: `hzcode -p` prints one turn as `text`, `json` or `stream-json` with canonical exit codes; approvals fail closed.
- **Server mode (single client)**: `hzcode serve` speaks NDJSON JSON-RPC on stdio with `session.create`, `list`, `subscribe`, `prompt`, `rewind` and `fork`.
- **Hooks**: lifecycle hooks read from `hooks.json`; a malformed file refuses to run hooks rather than silently skipping them.
- **Project instructions**: `AGENTS.md`, `CLAUDE.md` and other tools' rule files load as peers, with lazy nested loading; `/memory` and `/init` manage them.

**Providers**

- **Provider adapters**: Anthropic, OpenAI, Google, NVIDIA NIM (first-class, `NVIDIA_API_KEY`), Ollama, any OpenAI-compatible endpoint, and an offline mock; an unknown provider id fails loud instead of falling back. Provider usage/cost is parsed from all common cache/reasoning token dialects, with catalog prices preferred when registered.
- **User provider registry**: endpoints are declared as data in `config.json`, not code.

## How it works

```
  user / script / client
          |
          v
  +--------------------------+   proposes tool calls
  |  TypeScript on Bun       | <---------------------- model provider
  |  agent loop, tools, TUI, |   (Anthropic, OpenAI, Google,
  |  sessions, hooks, server |    Ollama, OpenAI-compatible)
  +------------+-------------+
               |  NDJSON over stdio:  guard.check / record / verify ...
               v
  +--------------------------+
  |  hz-kernel (Rust)        |  G1: ask (with leaseId) / deny
  |  guard, leases, policy,  |  admit or refuse every effect
  |  hash-chained event log, |
  |  receipts, anchors       |
  +------------+-------------+
               |  admitted effect, then a receipt
               v
       files, processes, network        state: <workspace>/.hz/state/
```

The runtime asks the kernel to authorise each effect. If the kernel says `ask`, the TUI shows a prompt (`y`, `n`, `a`); an `always` answer becomes a time-limited lease that names the exact target. After the effect runs, a receipt is appended to the chain. The two sides share a frozen contract (`app/src/contracts.ts`), and event and receipt hashes are byte-identical between the Rust and TypeScript implementations.

The runtime reports its kernel mode on startup. In `trusted` mode the Rust kernel is running. Kernel discovery, verification and transport failures can lead to `untrusted` mode. The TypeScript fallback handles supported operations in the agent process. Its audit read and recovery behavior differs from the Rust path. Runtime startup restricts the permission mode to read-only unless EffectHost is off and the user explicitly passes `--allow-untrusted`.

## Install

Use the source build below. The compiled Windows CLI completed an offline mock turn in the release audit. The Windows loose installer reported success from an empty prefix, but its installed launcher could not find the app entry point. See [the release audit](./AUDIT.md) for the current package checks.

Requirements: [Bun](https://bun.sh) (developed with 1.2.14) and a Rust toolchain (developed with 1.92.0) for the kernel. Linux x86_64 is the tested platform.

```bash
git clone https://github.com/sarv-projects/HorizonCode.git
cd HorizonCode
(cd kernel && cargo build --release --locked)   # builds kernel/target/release/hz-kernel
(cd app && bun install)                          # dev type definitions only
./bin/hzcode --version
```

The Unix `bin/hzcode` launcher runs `app/src/cli.ts`. The in-checkout PowerShell and cmd launchers run `app/src/main.ts`. Each passes Bun's `--no-env-file`, so a workspace `.env` cannot select the kernel, provider endpoint, anchor key or sandbox mode. Put the `bin` directory on your `PATH` to run `hzcode` from anywhere. Provider keys can be exported normally or placed in `~/.config/horizon/env` (0600). If kernel startup fails, the runtime defaults to **read-only**. Use `HZ_KERNEL_PIN=require` to reject a missing expected digest.

## Quickstart

```bash
./bin/hzcode                          # chat bar; offline mock model unless a provider is configured
./bin/hzcode --mock                   # force the offline mock model
./bin/hzcode -p "list files" --mock --output-format json
./bin/hzcode -p "summarise this repo" --permission-mode read-only
./bin/hzcode --continue               # resume the last session
./bin/hzcode serve                    # single-client NDJSON JSON-RPC on stdio
./bin/hzcode web                      # localhost 127.0.0.1 read-only Receipt Chain, Diff Review & Checkpoint Timeline UI
./bin/hzcode share                    # export a self-contained offline HTML session replay
./bin/hzcode doctor                   # check this install: OK/WARN/FAIL with a fix per problem
./bin/hzcode config check             # report config keys the loader would silently ignore
./bin/hzcode commit --preview         # draft a commit message from the staged diff (no commit)
```

The mock model needs no key and exercises the whole path: tool call, guard, receipt. A JSON turn looks like this:

```json
{"type":"result","result":"...","sessionId":"...","exit":{"terminal":"succeeded","code":0,"detail":"turn_end"},"usage":{"model":"mock-1",...},"toolCalls":1,"changedFiles":[]}
```

Every run writes receipts and the event log under `<workspace>/.hz/state/kernel/` (a workspace that already has `.hzcode/` keeps using it).

Piped input without `-p` runs headless, one message per line. `hzcode serve` answers `server.hello` first:

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"server.hello","params":{}}\n' | ./bin/hzcode serve
```

`hzcode doctor` is diagnose-only. It checks the Bun version, the kernel binary and its `--selftest`, trusted or untrusted kernel mode, the config file, the provider, key presence (the key itself is never printed) and model, workspace and state-directory permissions, git, and the terminal (TTY, colour level, UTF-8 locale, `NO_COLOR`). It prints one line per check with a `fix:` line under every WARN or FAIL, and exits 1 if anything FAILs. `--json` gives the same report as JSON, suitable for a support ticket. `--fix <check>` prints read-only export hints for one check (for example `hzcode doctor --fix effect.host` suggests `HZ_EFFECT_HOST_KERNEL=default` for prototype kernel-routed mutations and `=require` as the fail-closed honesty gate). Its only filesystem touch is the kernel selftest's scratch directory under the OS temp dir, removed afterwards.

Prototype EffectHost routing: `HZ_EFFECT_HOST_KERNEL=default` routes eligible `write` / `edit` / argv-only `shell` / reduced `apply_patch` / literal `ast_edit` through the kernel like `=1`, falling back to Bun when ineligible (does not silently change production defaults). `HZ_EFFECT_HOST_KERNEL=require` refuses Bun-owned mutations that cannot kernel-route.

Other flags: `--workspace <path>`, `--model <name>`, `--max-steps <n>`, `--max-tokens <n>`, `--max-wall-ms <n>` (0 means unlimited). `hzcode --help` prints the full list.

## Providers and configuration

Configuration is resolved in this order: environment variables, then `~/.config/horizon/config.json`, then detection from provider keys, then the mock. An existing `~/.hzcode/config.json` is still honoured.

| Setting | Environment | `config.json` key |
|---|---|---|
| Provider | `HZ_PROVIDER` (`anthropic`, `openai`, `google`, `ollama`, `mock`, or a registry id) | `provider` |
| Model | `HZ_MODEL` | `model` |
| API key | `HZ_API_KEY`, or `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY` | `apiKey` |
| Base URL | `HZ_BASE_URL` | `baseUrl` |
| Budgets | `HZ_MAX_STEPS`, `HZ_MAX_TOKENS`, `HZ_MAX_WALL_MS` | none |

If `HZ_PROVIDER` and the config file name no provider, a vendor key variable selects one (checked in the order Anthropic, OpenAI, Google). Ollama needs no key.

**Any OpenAI-compatible endpoint** is declared in the user config as data. Only the user config is read for this; a workspace file cannot register a provider.

```json
{
  "provider": "my-gateway",
  "providers": [
    {
      "id": "my-gateway",
      "baseUrl": "https://llm.example.com/v1",
      "envKey": "MY_GATEWAY_KEY",
      "models": ["my-model"]
    }
  ]
}
```

An `id` must match `[a-z0-9-]` and must not collide with a built-in. An entry may carry `apiKey` or `envKey`; with neither, it is treated as keyless (a local vLLM server, for example). `protocol` is `openai-chat`, the only value in v1. A malformed entry is skipped with a notice rather than stopping startup. A registered provider with no model fails with a readable error instead of sending a placeholder id.

Other user-config files: `policy.json` (kernel rules), `hooks.json`, `agents/*.md` (profiles), and `mcp` / `lsp` sections in `config.json`. Workspace files can narrow these but not widen them.

## Slash commands

These are the commands in the chat bar, as printed by `/help`.

| Command | Description |
|---|---|
| `/help` | this list |
| `/new` | start a fresh session |
| `/model [name]` | show or switch the model |
| `/files` | tools the assistant can use |
| `/context` | what the next request will carry |
| `/plan [on\|off]` | toggle plan mode (writes are staged) |
| `/mode [name]` | show or set the permission mode: default, plan, accept-edits, read-only |
| `/changes` | review staged changes and diffs |
| `/apply` | write the staged changes |
| `/discard` | drop the staged changes |
| `/fork [n]` | branch this chat into a new session (n = checkpoint number, else everything so far) |
| `/sessions` | recent sessions with fork lineage (resume a fork with `hzcode --resume <id>`) |
| `/rename <title>` | retitle this session |
| `/retry` | drop the last reply and ask the same question again |
| `/theme [name]` | dark, light, auto or mono (`NO_COLOR` is always respected) |
| `/think` | show the last reasoning block (rich mode) |
| `/stats` | message, tool call and token counts for this chat |
| `/export [json\|html]` | write the chat to `.hz/exports` (html shows the receipt chain status; secret-like values are masked) |
| `/copy` | copy the last answer to the clipboard (terminal OSC 52) |
| `/rewind [n]` | list checkpoints; n restores the files changed since one |
| `/memory` | which instruction files (AGENTS.md, CLAUDE.md, ...) are loaded (alias `/instructions`) |
| `/image <path>` | attach an image for multimodal input (or reference `@file.png` inline) |
| `/init` | draft an AGENTS.md for this repo (staged; you review it, then `/apply`) |
| `/exit` | leave (Ctrl+D also works) |

Prompt templates in `<workspace>/.hz/commands/*.md` (or `~/.config/horizon/commands/`) add custom `/name args` commands; they are listed under `/help`, can also run as `hzcode run <name> [args]`, and never shadow a built-in. Tab completes `/commands` and `@paths`, and `Shift+Tab` toggles between `PLAN` and `ACT` modes. Ctrl+C stops the current answer (again to leave), Ctrl+D leaves, and the up and down arrows recall earlier messages.

Plan mode stages every write instead of performing it. `/changes` shows the staged diffs, `/apply` writes them, `/discard` drops them.

## Permission modes

Set with `--permission-mode <mode>`, `/mode <mode>`, or `permissionMode` in the user config. Workspace files cannot change it.

| Mode | Behaviour |
|---|---|
| `default` | the guard decides and you answer the asks |
| `plan` | writes are staged for review with `/changes` and `/apply` |
| `accept-edits` | in-workspace write and edit asks are answered yes, except CI, hook, manifest and shell-rc files; shell and everything else still ask |
| `read-only` | every write, shell command and MCP tool call is refused before it can reach the guard |

A kernel deny always wins over a mode. There is no bypass mode: it would also answer network, spawn, MCP and shell asks, leaving only the deny list.

## Project instructions

These files load as peers: `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `CONVENTIONS.md`, `.github/copilot-instructions.md`, `.cursorrules`, `.cursor/rules/*.mdc` (only `alwaysApply: true`) and `.windsurfrules`.

Precedence runs from least to most specific, and later wins: user `~/.config/horizon/`, then the repository root down to the working directory, then `.hz/AGENTS.md` and local overrides. Your own messages win over every file. A nested `AGENTS.md` or `CLAUDE.md` below the working directory loads when a tool touches a file under it.

Files are capped at 32 KB each and 128 KB in total, symlink escapes are refused, and the files are treated as conventions, never as permissions. `/memory` shows what is loaded; `/init` drafts an `AGENTS.md` for review.

## Agent profiles

The `agent` tool delegates a task to a subagent. A `profile` selects a preset. A profile can only narrow the parent's tool set, and the kernel guard still decides every effect a subagent attempts.

| Profile | Modifies files | Tools | Step cap | Returns |
|---|---|---|---|---|
| `explore` | no | `read`, `grep`, `glob`, `repo_map`, `ast_search`, `lsp` | 12 | concise findings with `path:line` |
| `plan` | no | same read-only set | 12 | a structured plan with steps, files and risks |
| `code` | yes | read-only set plus `write`, `edit`, `shell`, `todo`, `apply_patch`, `ast_edit`, `undo` | 20 | the result of one scoped implementation task |
| `review` | no | same read-only set | 12 | findings with `path:line` and severity |

Add your own as Markdown files with front-matter (`name`, `description`, `tools`, `model`, `max_steps`) in `~/.config/horizon/agents/` or `<workspace>/.hz/agents/`. A preset naming a tool outside the ceiling is refused and listed.

## Performance

Source file counts and release kernel binary sizes were updated on 2026-12-08 (commit `a6863d6`); line counts were measured on 2026-11-26, and the timing and memory rows were measured on 2026-11-09 and not repeated (the startup medians in the gate table below are from the same day). Environment: x86_64, 8 cores, Linux, Bun 1.2.14, Rust 1.92.0, running as root in a sandbox container. These are single-machine numbers, not a benchmark suite, and they exclude model latency.

| Metric | Value | How it was measured |
|---|---|---|
| Headless turn, mock model | 0.173 s median (range 0.164 to 0.182 s) | 10 runs of `printf 'list files\n' \| bin/hzcode` in a fresh `$HOME` and workspace; wall time of the whole process, including kernel spawn, one tool call and its receipt |
| Kernel self-test | 40 checks *(4 ms timing from 2026-11-09; Windows: 40 checks, 1 skipped)* | `hz-kernel --selftest --state-dir <tmp>`, wall time |
| Kernel binary | ~3.0 MiB (`3,079,792` B Linux; `3,153,920` B Windows) *(2026-12-08)* | Release profile (`hz-kernel` / `hz-kernel.exe`); companion `hz-sandbox-exec` is `596,408` B Linux / `188,928` B Windows |
| Idle memory of the chat bar | 85 MB RSS for the Bun process, plus 1 MB for the kernel child | `hzcode --mock` in a PTY, VmRSS from `/proc/<pid>/status` three seconds after the banner; 87 MB after running `/help`, `/files`, `/mode`, `/memory`, `/rewind` and `/sessions` |
| TypeScript source | 590 files *(2026-12-08; 145,379 lines as of 2026-11-26)* | all `*.ts` under `app/src` (`761` test files live in `app/tests`), comments and blank lines included |
| Rust source | 48 files *(2026-12-08; 33,683 lines as of 2026-11-26)* | all `*.rs` under `kernel/src` (including inline unit tests), comments and blank lines included |
| Runtime dependencies | 0 | `app/package.json` has only `devDependencies` (type definitions and the TypeScript compiler) |

No comparison with other agents is made here, because none was measured on the same machine with the same model.

## Testing and CI

The nine gates run through one entry point, `bash ops/gates.sh`, which CI also calls:

| Gate | What it checks |
|---|---|
| `rust-kernel-suite` | `cargo test --locked` |
| `kernel-selftest` | `hz-kernel --selftest` |
| `ts-typecheck` | `tsc --noEmit` over the app |
| `ts-suite` | `bun test` |
| `e2e-headless-smoke` | a mock turn end to end with receipts |
| `e2e-budget-rail` | the step budget stops a run with its exit code |
| `e2e-usage-error` | a bad flag exits with the usage error |
| `startup-latency` | median of 5 runs of `hzcode --version` (500 ms ceiling) and of a mock turn (1000 ms ceiling); measured medians are 96 ms and 198 ms |
| `ruling-ceiling` | verifies `docs/28-implementation-status.md` §3 ruling count stays at or below the ceiling (970) |

Results from a run on 2026-11-10 on this tree (as root in a sandbox container):

- `cd kernel && cargo build --release --locked && cargo test --locked`: all cargo tests pass in the final gate; re-measure for counts (the old 49+50 figures are obsolete).
- `hz-kernel --selftest`: `SELFTEST OK (25 checks)`.
- `cd app && bun run typecheck && bun test`: typecheck 0 errors; the final tree's suite passes (`ops/gates.sh` `ts-suite`, 2026-11-16). Re-measure for an exact count.
- `bash ops/gates.sh`: all 9 gates pass (to be re-run at release).

The 8 skips are chmod-based tests that cannot bind when the process runs as root, so they skip by design; the run above was as root. The same suite also runs on hosted CI as a non-root user, where they execute.

The hosted workflow is [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) (synced from `ops/ci/github-actions.yml`), running the `gates` job on `ubuntu-latest`, the `container-overlayfs` (`ubuntu:24.04`) job for overlayfs `EXDEV`/rename coverage, and the `cross-platform` (`macos-latest`, `windows-latest`) matrix with reproducible Rust release builds. The e2e gates pin the provider to `mock` under a throwaway `HOME`, so CI uses no keys and no model network access.

## Status and limitations

Pre-release. The Windows source TUI completed a mock turn, and release qualification is still open. See the [Desktop release audit](./AUDIT.md#desktop-release-audit-2026-12-05) for observed results and release blockers.

- **OS sandboxing (partial).** On Linux, optional `hz-sandbox-exec` can apply seccomp, resource limits, namespaces, and Landlock to eligible children when the helper and host support it. Windows uses the Job Object paths described below. Routed egress qualification remains open. `hzcode doctor` / `ops/landlock-probe.sh` report host capability separately from enforcement.
- **Installation.** Build and launch from the checkout. The Windows loose installer copies launchers without the app entry point they require, and a fresh-prefix smoke failed to launch. Homebrew and WinGet definitions are pre-release inputs.
- **Live providers.** Live runs have been exercised only against an OpenAI-compatible endpoint (NVIDIA NIM). The Anthropic, OpenAI, Google and Ollama adapters are covered by tests against recorded and mock streams, not by live runs against those vendors.

| Quality check | Provider / model | Date | Result |
|---|---|---|---|
| Tool hygiene evals (key-free) | `scripted` | 2026-11-10 | 8/8 pass (`tests/core/hygiene-evals.test.ts`) |
| NVIDIA NIM connection smoke | `ops/nvidia-smoke.sh` | 2026-11-11 | pass models list with repo `.env` (CRLF-safe) |
| NVIDIA NIM models API | `integrate.api.nvidia.com` | 2026-11-11 | pass (`tests/providers/nvidia-live.test.ts` with `NVIDIA_API_KEY`; lists 100+ model ids) |
| NVIDIA NIM chat turn | `minimaxai/minimax-m3.1-flash` + repo `.env` key | 2026-11-11 | **pass** (`ops/nvidia-chat-probe.sh` HTTP 200; headless `hzcode -p`); default `.env` `HZ_MODEL` still **410 EOL** — point at a deployed id |
| models.dev catalog snapshot | committed `models-dev.curated.json` + optional user cache | 2026-11-12 | third-party metadata — see `NOTICE`; refresh via `hzcode models refresh`; optional poll `HZ_MODELS_POLL_MS` |
| Landlock host probe | `ops/landlock-probe.sh` | 2026-11-11 | pass exit 0\|3 (`tests/ops/landlock-probe.test.ts`; probe reports host capability — enforcement is via `hz-sandbox-exec`) |
| TUI `/model` + `/models` | mock + NVIDIA catalog ids | 2026-11-11 | pass (`pty.test.ts`, `list-models.test.ts`, `models-slash.test.ts`; live `/model <id>` on 2026-11-09 in `CURRENT_RUN` §5.0.2 item 9) |
| Memory FTS recall | deferred `memory_search` | 2026-11-11 | pass (`memory-store.test.ts`, `memory-search.test.ts`) |

- **No benchmarks.** Same-model head-to-head comparisons have not been run. No ranking or token-efficiency claim is made.
- **Platforms.** Linux x86_64 is the primary tested platform; CI matrix jobs also run on `macos-latest` and `windows-latest` (`.github/workflows/ci.yml`, `ops/ci/github-actions.yml`). The helper has a Linux confinement implementation, a Windows Job Object implementation with a spawn-before-assignment gap, and an exit-2 refusal on macOS. The direct Windows kernel runner uses job assignment at process creation. Windows Job Objects and the TUI's advisory egress status do not establish filesystem or network confinement.
- **Not wired by default.** Speculative execution exists as code and tests but is off, and a test pins it inert. The guardian is advisory unless `HORIZON_GUARDIAN=enforce`. The language server loop is off until you configure a server. Hashline anchors are opt-in.
- **Partial.** Per-model tool dialects beyond `apply_patch` (the routing table exists, one dialect ships). `hzcode serve` accepts one client over stdio JSON-RPC as the primary headless server (no public SDK); `hzcode web` (`127.0.0.1`) and `hzcode daemon` provide local loopback HTTP/WS surfaces. Workspace trust loads hooks, skills, agent presets, **MCP** and **providers** when listed in `trustedWorkspaceHooks` and digests match `trust.json` (see `docs/33` §6.2).
- **Partial / not started.** Reduced alt-screen fullscreen ships (cell buffer, layout, differential frames); MITM or routed egress proxy is prototype-only; EffectHost and independent receipt postimage are partial; no same-model benchmarks.
- **Partial.** Scrollback is the default; a reduced alt-screen mode ships behind `--fullscreen` / `HZ_TUI_MODE=fullscreen` (ruling **221**; residuals remain). Linux OS confinement via `hz-sandbox-exec` (Landlock/seccomp/netns/rlimits when host canary allows; macOS/Windows open). Deferred **`debug`** tool (DAP launch/step/attach slices; live dlv/js-debug e2e open). Deferred **`memory_search`** (FTS5 + `MEMORY.md` + dream plan; embeddings/auto-apply open).
- **Tamper-evident, not tamper-proof.** See Features. In `untrusted` mode the guarantees are weaker still.

The authoritative status table is `CURRENT_RUN.md` §5.0, and the implemented-versus-designed map is [`docs/28-implementation-status.md`](./docs/28-implementation-status.md). Many capabilities described in `docs/` (web and desktop apps, IDE bridge, SDKs, plugin marketplace, collaboration, voice) are designs, not shipped code.

## Documentation

**Coding agents:** [`AGENTS.md`](./AGENTS.md) first (onboarding + docs≠complete-tree rule). Then [`docs/FULL-BACKLOG-2026-11-13.md`](./docs/FULL-BACKLOG-2026-11-13.md) and [`docs/33-handoff.md`](./docs/33-handoff.md). Spec index: [`docs/00-index.md`](./docs/00-index.md).

| Read | For |
|---|---|
| [`docs/FULL-BACKLOG-2026-11-13.md`](./docs/FULL-BACKLOG-2026-11-13.md) | **The backlog** (queue + §Z what to do first + P0 bars) |
| [`docs/AGENT-DOC-NAVIGATION.md`](./docs/AGENT-DOC-NAVIGATION.md) | `repo_take/` + code paths (optional detail) |
| [`docs/GOAL-PROGRESS.md`](./docs/GOAL-PROGRESS.md) | honest goal status (NOT COMPLETE) and wave residuals |
| [`docs/28-implementation-status.md`](./docs/28-implementation-status.md) | what is implemented, with evidence commands |
| [`CURRENT_RUN.md`](./CURRENT_RUN.md) | current state, open work and exact continuation steps |
| [`docs/research/README.md`](./docs/research/README.md) | the upstream research notes and the pinned upstream commits ([`upstream-pins.md`](./docs/research/upstream-pins.md)) behind the steal list |
| [`docs/30-steal-list.md`](./docs/30-steal-list.md) | every borrowed idea with its upstream URL, status and what is deferred |
| [`docs/33-handoff.md`](./docs/33-handoff.md) | hand-off for a new maintainer or coding agent: repo map, commands, invariants, PR history, the full deferred backlog with upstream links |
| [`docs/11-authority-safety.md`](./docs/11-authority-safety.md) | threat model, guard, leases, receipts |
| [`docs/09-tools.md`](./docs/09-tools.md) | the tool catalogue (designed superset; `/files` shows what is registered) |
| [`docs/13-tui.md`](./docs/13-tui.md) | the terminal UI |
| [`docs/14-surfaces.md`](./docs/14-surfaces.md) | headless, server and other surfaces |
| [`docs/03-hld.md`](./docs/03-hld.md) | high-level architecture |
| [`docs/31-design-summary.md`](./docs/31-design-summary.md) | the designed capability list (the former long README) |
| [`AUDIT.md`](./AUDIT.md), [`docs/29-final-audit.md`](./docs/29-final-audit.md) | audits of the design set |

## Contributing

Run the gates before sending a change:

```bash
(cd kernel && cargo build --release --locked && cargo test --locked)
(cd app && bun install && bun test)
bash ops/gates.sh
git checkout -- app/bun.lock   # bun install may rewrite the lockfile
```

Claims in documentation should cite a command that produces them; `docs/28-implementation-status.md` shows the convention. The interface shared by both runtimes is `app/src/contracts.ts`; change it in both implementations together. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for contribution workflow and [`SECURITY.md`](./SECURITY.md) for security reporting.

## Licence

Not yet chosen. The repository has no `LICENSE` file, so no licence is granted until one is added. See `docs/LICENSE-STATUS.md` for the honest status ladder; third-party attribution rows live in `NOTICE` (hygiene only, not a grant of rights). `hzcode doctor` reports `repo.license`.
