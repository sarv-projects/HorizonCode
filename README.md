# HorizonCode (`hzcode`)

[![CI (gates, container-overlayfs, cross-platform)](https://github.com/sarv-projects/HorizonCode/actions/workflows/ci.yml/badge.svg)](https://github.com/sarv-projects/HorizonCode/actions/workflows/ci.yml)

**The terminal coding agent built on an execution constitution: model reasoning is separated from the authority to mutate.**

HorizonCode (`hzcode`) combines a zero-dependency TypeScript/Bun agent runtime with a compiled Rust safety kernel (`hz-kernel`). Run it with **Anthropic, OpenAI, Google Gemini, NVIDIA NIM, Ollama, or any OpenAI-compatible endpoint**—and get scrollback-native terminal ergonomics, deterministic tool repair, live loop telemetry, Code Mode execution, and hash-chained receipts for every file edit, shell command, and MCP call.

---

## Why HorizonCode?

Most coding agents ask you to choose between **speed**, **model freedom**, and **control**. HorizonCode is engineered so you do not have to trade them off:

- **Authority-separated safety by design:** The LLM proposes actions; the Rust kernel (`hz-kernel`) evaluates policy (`deny > lease > ask`), mints target-bound one-use leases, and appends tamper-evident SHA-256 hash-chained receipts (`events/*.jsonl` + `receipts.jsonl`). There is deliberately no silent bypass mode.
- **Built for real engineering flow:** A scrollback-native TUI that keeps your native terminal history intact, instant `Shift+Tab` `PLAN ⇄ ACT` staging, single-key approval cards (`y`/`n`/`a`), `/rewind` file checkpoints, `/fork` session branching, agent-vs-external diff hunk attribution (`[agent]` / `[ext]` / `[mix]`), and multimodal `@file.png` / `/image` input.
- **Zero vendor lock-in & zero runtime npm dependencies:** Switch providers or models mid-session (`/model`), bring your own API keys or custom OpenAI-compatible gateways, or run offline with Ollama or `--mock`. The entire `app/` runtime has **0 runtime dependencies**.
- **Self-healing, observable agent loop:** Deterministic schema-driven tool-input repair (`tool-input-repair.ts`) automatically fixes cross-harness tool aliases (`read_file` → `read`, `bash` → `shell`) and type mismatches *before* guard admission, while the DeepSeek-inspired `AgentLoopMonitor` streams live TTFT, decode tok/s, tool latency, and escalating repeat-tool guards (`[loop-monitor]`).
- **Visual audit & offline sharing:** Launch `hzcode web` for a local `127.0.0.1` Receipt Chain, Diff Review, and Checkpoint Timeline inspector, or run `hzcode share` to export a self-contained offline HTML session replay.

> **Pre-release notice (`v0.1.0`, Goal: NOT COMPLETE):** HorizonCode's prototype trust spine and Waves 1–5 superset capabilities are tested and live-verified, but release qualification and P0 universal EffectHost / routed egress bars remain open. See [Status and limitations](#status-and-limitations) and [`AUDIT.md`](./AUDIT.md).

---

## Product Capabilities at a Glance

| Pillar | What ships today |
|---|---|
| **Trust & Audit** | Rust `hz-kernel` (`deny > lease > ask`, 40-check `--selftest`), hash-chained events & receipt v2 `postimageRows`, optional HMAC anchors (`HZ_ANCHOR_KEY`), `hzcode doctor`, `hzcode web`, `hzcode share` |
| **Agent Loop & Telemetry** | Live `[loop-monitor]` telemetry (TTFT, decode tok/s, LLM/tool ms, escalating `[3,5,8]` repeat-tool guard), deterministic pre-guard `repairToolInput` (`<tool-repair>`), per-session doorbell `SessionRunCoordinator`, `PromptCacheForensics`, dual-path `microCompact`, `StreamingToolExecutor`, step/token/wall-clock budgets |
| **Editing & Code Intelligence** | **44 statically registered tools**: multi-rung CRLF-safe edit ladder + Verified Selection + `apply_patch` + `ast_search`/`ast_edit`, `repo_map` (typed-array PageRank), `code_navigate` (definition/references), `symbol-graph` (`exportsOfFile`, `referencesOfFile`, `searchSymbols`, `symbolBlastRadius`), optional LSP diagnostics |
| **Version Control & Review** | Git tools (`git_status`, `git_diff`, `git_log`, `git_blame`), deferred read-only Jujutsu VCS (`jj_status`, `jj_diff`, `jj_log`), agent-vs-external hunk attribution (`[agent]` / `[ext]` / `[mix]`), `hzcode commit` & `--agent-only` selective commit, `/rewind` checkpoints |
| **Code Mode, MCP & Browser** | Sandboxed JS/TS `code_mode` (`Bun.Transpiler` TS erasure, keyed control frames, empty-output notice, revisioned catalog snapshots), MCP stdio + stateless HTTP + split drop/cold-start backoff & 30-day listing cache + `PiiVault`, Accessibility-Tree diff-only CDP (`browser-cdp.ts`) |
| **Terminal & Surfaces** | Scrollback-native TUI + optional `--fullscreen`, `Shift+Tab` `PLAN ⇄ ACT`, single-key approval card, bracketed paste, `/fork`, `/rewind`, `/think`, `/theme`, headless `-p` (`text`/`json`/`stream-json`), `hzcode serve` (JSON-RPC), `hzcode web`, `bun run batch` |
| **Providers** | Anthropic, OpenAI, Google Gemini, NVIDIA NIM (first-class), Ollama, custom OpenAI-compatible gateways, offline `--mock`; model-family reasoning timeouts (600s/900s/1200s) and expanded failure/media-limit taxonomy |

---

## Contents

- [Why HorizonCode?](#why-horizoncode)
- [Product Capabilities at a Glance](#product-capabilities-at-a-glance)
- [How It Works](#how-it-works)
- [Install](#install)
- [Quickstart](#quickstart)
- [Providers and Configuration](#providers-and-configuration)
- [Core Features (Detailed)](#core-features-detailed)
- [Slash Commands](#slash-commands)
- [Permission Modes](#permission-modes)
- [Project Instructions](#project-instructions)
- [Agent Profiles](#agent-profiles)
- [Performance & Measured Tree Metrics](#performance--measured-tree-metrics)
- [Testing and CI](#testing-and-ci)
- [Status and Limitations](#status-and-limitations)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Licence](#licence)

---

## How It Works

```
  user / script / client
          |
          v
  +--------------------------+   proposes tool calls
  |  TypeScript on Bun       | <---------------------- model provider
  |  agent loop, repair,     |   (Anthropic, OpenAI, Google,
  |  loop-monitor, 44 tools, |    NVIDIA NIM, Ollama, custom)
  |  TUI, sessions, server   |
  +------------+-------------+
               |  NDJSON over stdio:  guard.check / effect.execute / receipt.issue / verify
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

1. **Pre-admission repair:** Before any tool call reaches the guard, `repairToolInput` resolves known cross-harness aliases (e.g. `read_file` → `read`, `bash` → `shell`) and deterministically coerces schema-compatible types so the kernel authorizes and digests the exact canonical arguments that execute.
2. **Kernel authorization:** The runtime asks `hz-kernel` to evaluate the effect (`deny > lease > ask`). On `ask`, the TUI presents a single-key approval card (`y`, `n`, `a`); `a` mints a scoped, time-limited lease for that exact target.
3. **Receipt & telemetry:** Every executed tool appends a hash-chained receipt to `<workspace>/.hz/state/kernel/receipts.jsonl`. At turn completion, `AgentLoopMonitor` emits a compact telemetry line:
   ```text
   [loop-monitor] turns=1 steps=2 tools=2(err=0) llm=9973ms tool=5447ms avgTtft=1724ms decode=45.1tok/s
   ```
4. **Fail-closed fallback:** If `hz-kernel` cannot start or verify its pin, the runtime enters `untrusted` mode and restricts permissions to `read-only` unless EffectHost is off and `--allow-untrusted` is explicitly passed.

---

## Install

Requirements: [Bun](https://bun.sh) (tested with `1.2.14` on Linux and `1.3.14` on Windows) and a Rust toolchain (`1.92.0+`) for `hz-kernel`.

```bash
git clone https://github.com/sarv-projects/HorizonCode.git
cd HorizonCode
(cd kernel && cargo build --release --locked)   # builds kernel/target/release/hz-kernel(.exe)
(cd app && bun install)                         # dev type definitions only (0 runtime deps)
./bin/hzcode --version
```

- **Unix:** `./bin/hzcode` runs `app/src/cli.ts` with Bun's `--no-env-file` so an untrusted workspace `.env` cannot hijack provider endpoints, anchor keys, or sandbox settings.
- **Windows:** Run `bun run app/src/cli.ts` directly from the checkout (or add `bin` to `PATH`). Store personal provider keys in `~/.config/horizon/env` (`0600`) or your process environment.
- **Strict kernel pin:** Set `HZ_KERNEL_PIN=require` to reject a missing expected binary digest.

---

## Quickstart

```bash
# Interactive chat bar (uses configured provider, or offline mock if unconfigured)
./bin/hzcode

# Force offline mock model (zero keys, exercises full tool -> guard -> receipt path)
./bin/hzcode --mock

# Headless single-turn execution with live streaming JSON events & [loop-monitor] telemetry
./bin/hzcode -p "summarise this repo" --permission-mode read-only --output-format stream-json

# Resume previous session
./bin/hzcode --continue

# Local read-only web UI (Receipt Chain, Diff Review, Checkpoint Timeline)
./bin/hzcode web

# Export a self-contained offline HTML session replay
./bin/hzcode share

# Diagnose install, kernel pin, provider, model catalog, and host capabilities
./bin/hzcode doctor

# Draft a commit message from staged diff (no commit) or commit only agent-authored hunks
./bin/hzcode commit --preview
./bin/hzcode commit --agent-only

# Single-client NDJSON JSON-RPC server on stdio
./bin/hzcode serve
```

A headless `--output-format json` result looks like:

```json
{"type":"result","result":"...","sessionId":"...","exit":{"terminal":"succeeded","code":0,"detail":"turn_end"},"usage":{"model":"minimaxai/minimax-m3.1-flash","contextWindow":262144,"estimatedInputTokens":18583},"toolCalls":2,"changedFiles":[]}
```

Useful flags: `--workspace <path>`, `--provider <id>`, `--model <name>`, `--permission-mode <mode>`, `--max-steps <n>`, `--max-tokens <n>`, `--max-wall-ms <n>` (`0` = unlimited), `--fullscreen`. Run `hzcode --help` for the complete flag reference.

---

## Providers and Configuration

Configuration resolves in order: **environment variables** → **`~/.config/horizon/config.json`** (legacy `~/.hzcode/config.json` still honored) → **detected vendor API keys** → **offline mock**.

| Setting | Environment variable | `config.json` key |
|---|---|---|
| Provider | `HZ_PROVIDER` (`anthropic`, `openai`, `google`, `nvidia`, `ollama`, `mock`, or custom registry id) | `provider` |
| Model | `HZ_MODEL` | `model` |
| API key | `HZ_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `NVIDIA_API_KEY` | `apiKey` |
| Base URL | `HZ_BASE_URL` | `baseUrl` |
| Budgets | `HZ_MAX_STEPS`, `HZ_MAX_TOKENS`, `HZ_MAX_WALL_MS` | — |

### Custom OpenAI-Compatible Gateways

Declare any OpenAI-compatible host in `~/.config/horizon/config.json` (user config only; workspace files cannot register providers):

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

Omit `apiKey` and `envKey` for keyless local servers (such as vLLM or llama.cpp). Unknown provider IDs fail loud rather than silently falling back.

---

## Core Features (Detailed)

### Safety, Policy & Tamper-Evident Evidence
- **Rust authority kernel (`hz-kernel`):** Evaluates `deny > lease > ask`, enforces a structural symlink-lexical deny on `.hz/state/kernel/`, and loads malformed `policy.json` fail-closed.
- **Hash-chained receipts & logs:** Events and receipt v2 `postimageRows` are byte-identical between Rust and TypeScript (`canon.rs` ↔ `canon.ts`), verifiable via `log.verify` / `receipt.verify`, with optional HMAC anchoring (`HZ_ANCHOR_KEY`).
- **Prototype EffectHost routing:** `HZ_EFFECT_HOST_KERNEL=default` routes eligible `write`/`edit`/argv-only `shell`/reduced `apply_patch`/literal `ast_edit` through `hz-kernel`; `HZ_EFFECT_HOST_KERNEL=require` (auto-enabled with trusted kernel) refuses unrouted ambient fallbacks.
- **Guardian & per-line PTY approval:** Risky requests display an advisory `guardian: flag` line (`HORIZON_GUARDIAN=enforce` upgrades to blocking). Interactive `shell_session` admits each input line as its own `shell.exec`.

### Agent Loop, Reliability & Live Monitoring
- **DeepSeek-inspired `AgentLoopMonitor` (`app/src/core/loop-monitor.ts`):** Pure event-sourced projection wired directly into `runTurn`, tracking turns, steps, LLM vs. tool latency, average TTFT, decode tok/s, prototype-safe `Object.hasOwn` tool timing, and escalating `[3, 5, 8]` repeat-tool reminders.
- **Deterministic tool-input repair (`app/src/core/tool-input-repair.ts`):** Wired into `runToolCall` before guard admission—resolves cross-harness aliases (`read_file` → `read`, `bash` → `shell`, `write_file` → `write`, `edit_file` → `edit`, `list_files` → `glob`, `search_files` → `grep`, `workdir` → `cwd`), parses stringified JSON, coerces numeric/boolean strings and scalar-to-array values, drops optional `null`s, strips closed-object extras, and prepends a `<tool-repair>` note.
- **Provider lifecycle hardening (`timeout.ts`, `failure-codes.ts`, `session-run-coordinator.ts`):** Model-family-aware reasoning timeouts (600s/900s/1200s), expanded error/media-limit taxonomy (Z.ai, Cloudflare, DeepInfra, Novita, TGI, Google), and per-session doorbell serialization with `AbortSignal` interrupts.
- **Phase 2B runtime engines:** `PromptCacheForensics` (12-signal cache-break diagnosis), dual-path `microCompact` + 3-failure `AutoCompactCircuitBreaker`, provider-anchored `output-budget-fit`, `StreamingToolExecutor` with Bash-only sibling abort, and 4-phase lockfile-guarded `Auto-Dream` memory consolidation (`app/src/core/memory/auto-dream.ts`).

### Editing, Code Intelligence & Version Control (**44** Tools)
- **Edit ladder & Verified Selection:** Exact, relative-indent, unicode-fold, three-way, line-patch, and Verified Selection (`verified-selection.ts`: boundary quotes, `±3` line shift absorption, `@@refA-B@@` copy markers), plus `apply_patch`, opt-in `LINE:hash` hashline anchors, and in-tree `ast_search`/`ast_edit`.
- **Structural code intelligence:** `repo_map` (compiled typed-array PageRank + memoization), `code_navigate` (bounded lexical definitions & references), and `symbol-graph.ts` (`exportsOfFile`, `referencesOfFile`, ranked `searchSymbols`, transitive `symbolBlastRadius`).
- **Git & Jujutsu (`jj`) support:** Built-in `git_status`, `git_diff`, `git_log`, `git_blame`, deferred read-only `jj_status`, `jj_diff`, `jj_log` (`jj-read.ts`, guarded via `spawnOwned` + `fs.read`), `.jj` root detection, and `AGENTS.override.md` directory replacement.
- **Hunk attribution (`app/src/tui/hunk-review.ts`):** Tags review hunks as `[agent]`, `[ext]`, or `[mix]` with `acceptAgentHunksOnly` support so human edits are never clobbered.

### Code Mode, MCP & Browser Automation
- **Code Mode 2.0 (`codemode.ts`, `codemode-stubs.ts`):** Runs JS/TS programs inside a sandboxed Bun subprocess with keyed control frames, per-call Guard/Approve/Receipt admission, stderr hijacking fences (`arXiv:2602.15945v1`), `Bun.Transpiler` TypeScript erasure, empty-output notices (`CODEMODE_REPL_EMPTY_NOTICE`), typed output schemas for code-intel/git/jj tools, and revisioned catalog admission (`createCodemodeCatalogSnapshot`).
- **MCP resilience & `PiiVault` (`mcp/resilience.ts`, `pii-vault.ts`):** Stdio and stateless HTTP (`2026-07-28`) transports, split drop (1s→10s) vs. cold-start (4×) backoff, canonical 30-day tool-listing cache, on-demand `tool_search` discovery, and reversible `PiiVault` PII redaction.
- **AX-Tree Diff-Only Browser CDP (`browser-cdp.ts`):** Compact accessibility-tree snapshots with stable `ref_N` handles (`readAccessibilityTree`), structural diffs (`diffAccessibilityTrees`), `cdpEvalJs`, and `cdpClickRef` alongside guarded screenshot writes.

---

## Slash Commands

| Command | Description |
|---|---|
| `/help` | List built-in and custom commands |
| `/new` | Start a fresh session |
| `/model [name]` | Show or switch the active model |
| `/files` | List tools available in this session |
| `/context` | Inspect what the next model request will carry |
| `/plan [on\|off]` | Toggle plan mode (writes are staged for review) |
| `/mode [name]` | Show or set permission mode: `default`, `plan`, `accept-edits`, `read-only` |
| `/changes` | Review staged diffs |
| `/apply` | Apply staged changes through the guard |
| `/discard` | Drop staged changes |
| `/fork [n]` | Branch the conversation into a new session with lineage |
| `/sessions` | List recent sessions and forks (`hzcode --resume <id>`) |
| `/rename <title>` | Retitle the current session |
| `/retry` | Drop the last reply and re-run the prompt |
| `/theme [name]` | `dark`, `light`, `auto`, or `mono` (`NO_COLOR` always respected) |
| `/think` | Show the last reasoning block |
| `/stats` | Message, tool-call, and token counts |
| `/export [json\|html]` | Export chat to `.hz/exports` (secrets masked) |
| `/copy` | Copy last answer to clipboard (OSC 52) |
| `/rewind [n]` | List checkpoints or restore files to checkpoint `n` |
| `/memory` | Show loaded instruction files (`AGENTS.md`, `CLAUDE.md`, ...) |
| `/image <path>` | Attach an image for multimodal input (or use `@file.png` inline) |
| `/init` | Draft a staged `AGENTS.md` for this repository |
| `/exit` | Leave the session (`Ctrl+D` also exits) |

Custom prompt templates in `<workspace>/.hz/commands/*.md` or `~/.config/horizon/commands/` automatically register as `/name` commands (and `hzcode run <name> [args]`) without shadowing built-ins. Use `Tab` to autocomplete `/commands` and `@paths`, `Shift+Tab` to toggle `PLAN ⇄ ACT`, and `Ctrl+C` to interrupt a running turn.

---

## Permission Modes

Set via `--permission-mode <mode>`, `/mode <mode>`, or `permissionMode` in `~/.config/horizon/config.json` (workspace files cannot widen it):

| Mode | Behavior |
|---|---|
| `default` | Kernel guard decides; you answer every `ask` prompt |
| `plan` | Writes are staged for inspection with `/changes` and `/apply` |
| `accept-edits` | Auto-approves in-workspace `write`/`edit` asks (except CI, hook, manifest, and shell-rc files); shell and external actions still ask |
| `read-only` | Refuses every write, shell command, and MCP call before guard admission |

A kernel `deny` always wins. There is no bypass mode.

---

## Project Instructions

HorizonCode loads peer instruction files: `AGENTS.md`, `AGENTS.override.md` (replaces `AGENTS.md` in its directory), `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `CONVENTIONS.md`, `.github/copilot-instructions.md`, `.cursorrules`, `.cursor/rules/*.mdc` (`alwaysApply: true`), and `.windsurfrules`.

Precedence runs from least to most specific: `~/.config/horizon/` → repo root (`.git` or `.jj`) → working directory → `.hz/AGENTS.md` → local overrides → your direct prompt. Nested instruction files load lazily when a tool touches a path under them. Files are capped at 32 KB each / 128 KB total, symlink escapes are refused, and instructions are treated as conventions—never as permissions.

---

## Agent Profiles

The `agent` tool delegates scoped work to child subagents bounded by the parent's tool ceiling and kernel guard:

| Profile | Modifies files | Tools | Step cap | Output |
|---|---|---|---|---|
| `explore` | No | `read`, `grep`, `glob`, `repo_map`, `ast_search`, `lsp` | 12 | Concise findings with `path:line` |
| `plan` | No | Same read-only set | 12 | Structured plan with steps, files, and risks |
| `code` | Yes | Read-only set + `write`, `edit`, `shell`, `todo`, `apply_patch`, `ast_edit`, `undo` | 20 | Scoped implementation result |
| `review` | No | Same read-only set | 12 | Findings with `path:line` and severity |

Define custom presets as Markdown files with YAML front-matter (`name`, `description`, `tools`, `model`, `max_steps`) in `~/.config/horizon/agents/` or `<workspace>/.hz/agents/`.

---

## Performance & Measured Tree Metrics

Source counts were measured on **2026-12-15**; release kernel sizes on **2026-12-08**; timing/RSS baselines on **2026-11-09** (x86_64 Linux, Bun 1.2.14, Rust 1.92.0).

| Metric | Value | How it was measured |
|---|---|---|
| TypeScript source | **610 files** *(2026-12-15)* | `app/src/**/*.ts` (`878` test files in `app/tests/**/*.test.ts`) |
| Rust source | **52 files** *(2026-12-15)* | `kernel/src/**/*.rs` |
| Statically registered tools | **44 tools** *(2026-12-15)* | `app/tests/fixtures/tool-schemas.json` |
| Runtime npm dependencies | **0** | `app/package.json` has `devDependencies` only |
| Kernel binary | ~3.0 MiB (`3,079,792` B Linux; `3,153,920` B Windows) | Release build of `hz-kernel` / `hz-kernel.exe` |
| Kernel self-test | **40 checks** (Windows: 40 checks, 1 skipped) | `hz-kernel --selftest` |
| Headless turn (mock) | 0.173 s median (range 0.164–0.182 s) | 10 runs of `printf 'list files\n' \| bin/hzcode` (2026-11-09) |
| Idle TUI memory | 85 MB RSS (Bun) + 1 MB (kernel child) | `hzcode --mock` in PTY (2026-11-09) |
| `repo_map` warm latency | ~0.18–0.33 s warm / ~3.2 s cold *(2026-12-15, Windows)* | Typed-array PageRank + memoization on `app/` |

---

## Testing and CI

All nine CI gates run through `bash ops/gates.sh` (and `.github/workflows/ci.yml` across `ubuntu-latest`, `container-overlayfs`, `macos-latest`, and `windows-latest`):

| Gate | What it checks |
|---|---|
| `rust-kernel-suite` | `cargo test --locked` |
| `kernel-selftest` | `hz-kernel --selftest` |
| `ts-typecheck` | `bunx tsc --noEmit -p .` |
| `ts-suite` | `bun test` |
| `e2e-headless-smoke` | Offline mock turn end-to-end with receipts |
| `e2e-budget-rail` | Step budget stops run with canonical exit code 5 |
| `e2e-usage-error` | Invalid CLI flag exits with usage error code 2 |
| `startup-latency` | Median of 5 runs of `--version` (<500 ms) and mock turn (<1000 ms) |
| `ruling-ceiling` | Verifies `docs/28-implementation-status.md` §3 ruling ceiling (**1402**) across all 6 synced docs |

### Latest Measured Verification (2026-12-15, Windows `DESKTOP-SARV`, Bun `1.3.14`)

| Check | Result | Notes |
|---|---|---|
| `cd app && bun run typecheck` | **0 errors** (exit 0) | Full TS compile check |
| Waves 1–5 + regression suite (13 files) | **81 pass, 0 fail** (836 assertions) | Covers provider lifecycle, MCP resilience, Code Mode, symbol-graph, `jj_*`, hunk review, AX-tree CDP, `AgentLoopMonitor`, live `loop.ts` repair/monitor wiring, tool schema snapshot, doc ruling consistency (**1402**) |
| `bun run app/src/cli.ts doctor` | **41 ok, 35 warn, 0 fail** | Trusted `hz-kernel.exe` (`40 checks, 1 skipped`), `nvidia` + `minimaxai/minimax-m3.1-flash` (`262144` ctx) |
| Live headless run (`-p --output-format stream-json --permission-mode read-only`) | **Exit 0** | NVIDIA NIM `minimaxai/minimax-m3.1-flash` (zero CLI flags via `.env`), 2 parallel kernel-receipted `read` calls, `[loop-monitor] turns=1 steps=2 tools=2(err=0) llm=9973ms tool=5447ms avgTtft=1724ms decode=45.1tok/s` |
| Live interactive TUI run (`--permission-mode read-only`) | **Verified** | Live prompt on `jj-read.ts` (`r#39`), `[loop-monitor] turns=1 steps=2 tools=1(err=0) llm=8833ms tool=1361ms avgTtft=1780ms decode=25.6tok/s`, clean exit |

---

## Status and Limitations

HorizonCode is **pre-release (`v0.1.0`)** and **Goal: NOT COMPLETE**. Nothing is claimed `RELEASED`.

- **OS sandboxing (partial):** On Linux, `hz-sandbox-exec` applies seccomp, rlimits, namespaces, and Landlock when supported by the host (`ops/landlock-probe.sh`). Windows uses Job Object assignment on direct kernel runs; macOS helper returns exit 2. **Shell-net egress is never claimed `enforced`.**
- **P0 universal EffectHost & R170 (open):** Direct kernel routes cover eligible file mutations, reduced shell shapes, and Code Mode OwnerLog detach, while SessionStore SQLite OwnerLog, Windows ConPTY OwnerLog, full MCP live push subscriptions, and routed MITM egress remain open (`docs/GOAL-PROGRESS.md`).
- **Live provider coverage:** Live API runs have been verified against NVIDIA NIM (`minimaxai/minimax-m3.1-flash`). Anthropic, OpenAI, Google, and Ollama adapters are verified via recorded/mock stream test suites.
- **Installation:** Build and run from the source checkout; standalone installers (`WinGet`, `Homebrew`, Windows loose installer) remain pre-release.
- **No head-to-head benchmarks:** No same-model benchmark claims against other coding agents are made.
- **Tamper-evident, not tamper-proof:** Without an external HMAC anchor (`HZ_ANCHOR_KEY`), a local attacker with write access to `.hz/state/kernel/` can rewrite the chain; `untrusted` mode provides weaker guarantees still.

---

## Documentation

**Coding agents:** Start with [`AGENTS.md`](./AGENTS.md), then [`docs/FULL-BACKLOG-2026-11-13.md`](./docs/FULL-BACKLOG-2026-11-13.md) and [`docs/33-handoff.md`](./docs/33-handoff.md). Full spec index: [`docs/00-index.md`](./docs/00-index.md).

| Document | Purpose |
|---|---|
| [`CURRENT_RUN.md`](./CURRENT_RUN.md) | Live repo snapshot, Waves 1–5 summary, and verification commands |
| [`docs/28-implementation-status.md`](./docs/28-implementation-status.md) | Authoritative implemented-vs-designed ledger (rulings through **1402**) |
| [`docs/GOAL-PROGRESS.md`](./docs/GOAL-PROGRESS.md) | Honest goal status (`NOT COMPLETE`) and P0 release blockers |
| [`docs/FULL-BACKLOG-2026-11-13.md`](./docs/FULL-BACKLOG-2026-11-13.md) | Complete engineering backlog and §Z release-blocker queue |
| [`docs/33-handoff.md`](./docs/33-handoff.md) | Maintainer & coding-agent handoff: repo map, config keys, invariants |
| [`docs/30-steal-list.md`](./docs/30-steal-list.md) | Provenance ledger of digested capabilities (`opencode`, `codex`, `oh-my-pi`, `grok-build`, `aider`, `deepseek-harness`) |
| [`docs/08-runtime.md`](./docs/08-runtime.md) | Agent loop, repair, monitoring, compaction, and budgets |
| [`docs/09-tools.md`](./docs/09-tools.md) | Tool catalog and execution contracts |
| [`docs/11-authority-safety.md`](./docs/11-authority-safety.md) | Threat model, Rust guard, leases, receipts, and sandboxing |
| [`docs/13-tui.md`](./docs/13-tui.md) | Terminal UI architecture, approval cards, and hunk review |
| [`docs/14-surfaces.md`](./docs/14-surfaces.md) | Headless, JSON-RPC server, web inspector, and replay export |
| [`docs/03-hld.md`](./docs/03-hld.md) | High-level architecture and trust planes |
| [`docs/31-design-summary.md`](./docs/31-design-summary.md) | Designed superset capability summary |
| [`AUDIT.md`](./AUDIT.md), [`docs/29-final-audit.md`](./docs/29-final-audit.md) | Security and specification audits |

---

## Contributing

Run the verification gates before submitting changes:

```bash
(cd kernel && cargo build --release --locked && cargo test --locked)
(cd app && bun install && bun run typecheck && bun test)
bash ops/gates.sh
git checkout -- app/bun.lock   # keep lockfile unchanged if bun install touches it
```

Every documentation claim must cite an executed command (`docs/28-implementation-status.md`). Shared Rust↔TS types live in `app/src/contracts.ts` and must be updated together. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`SECURITY.md`](./SECURITY.md).

---

## Licence

No root `LICENSE` file has been chosen yet, so no licence is granted until one is added. See [`docs/LICENSE-STATUS.md`](./docs/LICENSE-STATUS.md) and `NOTICE` (third-party attribution hygiene only, not a grant of rights). `hzcode doctor` reports `repo.license`.
