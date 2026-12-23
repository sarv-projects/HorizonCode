---
title: CLI & Environment Reference
description: Command-line flags, slash commands, and environment variables for HorizonCode.
---

## Command-Line Flags

```bash
hzcode [options]
```

| Flag | Description |
| --- | --- |
| `-p, --print [text]` | Run headlessly for a single prompt, print the response, and exit (reads from stdin when `[text]` is omitted). |
| `--output-format <fmt>` | Output format with `-p`: `text` (default), `json`, or `stream-json`. |
| `--permission-mode <mode>` | Initial permission mode: `default`, `plan`, `accept-edits`, `full-auto`, `read-only`, or `bypass-permissions`. |
| `--dangerously-skip-permissions` | Alias for `--permission-mode bypass-permissions` (kernel hard denies stay enforced). |
| `--allow-untrusted` | Explicit dev opt-in to keep write/exec tools when the Rust kernel is absent or unverified. |
| `--mock` | Use the built-in deterministic `mock-1` provider (overrides `HZ_MODEL`); gated behind `HZ_ALLOW_MOCK_PROVIDER=1` (`HZ_ALLOW_MOCK_PROVIDER=1 hzcode --mock`) for offline demos/tests. |
| `--show-prompts` | Print the resolved system prompt (including `AGENTS.md` and skills) and exit. |
| `--workspace <path>` | Set the workspace root directory. |
| `--help` | Display CLI usage and available options. |

## Core Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `HZ_MODEL` | Catalog / connected default | Override the active model ID (ignored when `HZ_ALLOW_MOCK_PROVIDER=1` + `--mock` is passed). |
| `HZ_ALLOW_MOCK_PROVIDER` | `0` | Gate required (`1`) to enable `--mock` (`HZ_ALLOW_MOCK_PROVIDER=1 hzcode --mock`) for offline demos and tests. |
| `HZ_KERNEL_PIN` | `auto` | Kernel binary SHA-256 pin mode: `auto` (refuses `trusted` when unpinned), `require` (fail hard on missing pin), or `off` (explicit unpinned local dev). |
| `HZ_KERNEL_SHA256` | Manifest (`kernel/kernel.sha256`) | Expected 64-hex SHA-256 digest for the Rust `hz-kernel` binary. |
| `HZ_VERBOSE_NOTICES` | `0` | Show suppressed runtime and kernel diagnostic notices in the TUI (`HZ_DEBUG=1` also enables them). |
| `HZ_MARKDOWN_TRANSCRIPT` | `1` | Write Markdown session transcripts to `.hz/state/transcripts/`. Set `0` to disable. |
| `HZ_TODO_DURABLE` | `0` | Persist `todo` checklists across turns/restarts when set to `1`. |
| `HZ_EFFECT_HOST_KERNEL` | `require` (when kernel present) | EffectHost kernel enforcement mode. |
| `HZ_EFFECT_RECONCILE_BLOCK` | `off` (`resource` under EffectHost-on) | Effect-reconcile mutating block policy (`off` when EffectHost is off; reduced `resource` path filter when EffectHost spine is active and unset). |
| `HZ_MCP_LIST_CHANGED_POLL_MS` | `2000` (tighter under EffectHost-on) | Interval (ms) for polling MCP `list_changed` updates (`0` to disable). |

## Provider API Key & Cloud Variables

Set whichever provider credentials match your chosen model (or configure via `/connect`):

- **OpenAI:** `OPENAI_API_KEY` (optional `OPENAI_BASE_URL`)
- **Anthropic:** `ANTHROPIC_API_KEY`
- **Azure OpenAI:** `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT` (optional `AZURE_OPENAI_API_VERSION`)
- **Google Gemini:** `GEMINI_API_KEY`
- **Google Vertex AI:** `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION` (plus `GOOGLE_APPLICATION_CREDENTIALS` or ADC)
- **Amazon Bedrock & Mantle:** `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` (or `AWS_PROFILE`), and `BEDROCK_MANTLE_API_KEY` / `BEDROCK_MANTLE_BASE_URL`
- **OpenRouter & Ollama:** `OPENROUTER_API_KEY`, `OLLAMA_HOST`
- **Curated Presets (33):** `NVIDIA_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `BYTEPLUS_API_KEY`, `VOLCENGINE_API_KEY`, and other preset keys listed in `/connect`

## Subcommands

| Subcommand | Purpose |
| --- | --- |
| `hzcode [message]` | Launch interactive TUI (or run initial message). |
| `hzcode run <prompt>` | Execute a `.hz/commands` prompt in print mode. |
| `hzcode login <provider> [--device]` / `logout` / `auth` | Manage OAuth / provider credentials. |
| `hzcode models refresh [--force]` | Refresh the local provider/model catalog. |
| `hzcode mcp list [--workspace <path>]` | List configured MCP servers and status. |
| `hzcode tasks [--json]` | Inspect background/session tasks. |
| `hzcode daemon [--port <n>] [--host <addr>]` | Start loopback HTTP/WS daemon (default `127.0.0.1:4096`). |
| `hzcode serve` | Start single-attach NDJSON JSON-RPC server on stdio. |
| `hzcode acp [--http] [--host <addr>] [--port <n>]` | Start ACP v2 IDE server (stdio NDJSON or HTTP/SSE). |
| `hzcode h2h [--live] [--tasks N]` | Run head-to-head benchmark suite. |
| `hzcode verify-artifact --goal <text> [...]` | Verify a plan, diff, test output, or browser URL against a goal. |
| `hzcode config check [file]` / `keybind check [file]` | Validate config or keybind override JSON. |
| `hzcode commit [--preview] [--receipt] [--agent-only]` | Draft or create a receipt-backed git commit. |
| `hzcode suggest [task...]` | Recommend a model/effort for a task. |
| `hzcode doctor [--json] [--fix <check>] [--allow-untrusted]` | Run environment, kernel, and workspace diagnostics. |
| `hzcode session list \| fork <id> [--at n] \| export <id> \| verify <id> \| resolve <id> requeue\|drop\|cancel` | Manage and verify durable sessions. |
| `hzcode effect reconcile [--session <id>] [--probe]` | Inspect and reconcile `UNKNOWN` EffectHost entries. |
| `hzcode receipt show <receiptId>` | Inspect a signed kernel receipt. |
| `hzcode tui relaunch` / `web [--port <n>]` / `share [sessionId]` | Relaunch TUI, open web view, or export shareable session. |

Additional flags: `--worktree <name>`, `--provider <name>`, `--model <name>`, `--continue`, `--resume [id]`, `--session <id>`, `--restore [path]`, `--list-models [sub]`, `--show-repo-map`, `--analytics-log [path]`, `--review-fork`, `--max-steps <n>`, `--max-tokens <n>`, `--max-wall-ms <n>`, `--minimal` / `--scrollback`, `--studio`, `--fullscreen`, `--tui-mode <mode>`, `-v, --version`. Eval/batch scripts (`app/src/eval-run.ts --strict-pairing`, `app/src/batch-run.ts`) are documented in [Headless & CI](/automation/headless-and-ci/).
