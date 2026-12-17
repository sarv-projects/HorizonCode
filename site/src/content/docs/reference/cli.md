---
title: CLI & Environment Reference
description: Command-line flags, slash commands, and environment variables for HorizonCode.
---

## Command-Line Flags

```bash
bun run app/src/main.ts [options]
```

| Flag | Description |
| --- | --- |
| `-p, --print <prompt>` | Run headlessly for a single prompt, print the response, and exit. |
| `--output-format <fmt>` | Output format with `-p`: `text` (default), `json`, or `stream-json`. |
| `--permission-mode <mode>` | Initial permission mode: `default`, `plan`, `accept-edits`, `full-auto`, `read-only`, or `bypass-permissions`. |
| `--dangerously-skip-permissions` | Alias for `--permission-mode bypass-permissions` (kernel hard denies stay enforced). |
| `--allow-untrusted` | Explicit dev opt-in to keep write/exec tools when the Rust kernel is absent or unverified. |
| `--mock` | Use the built-in deterministic `mock-1` provider (overrides `HZ_MODEL`). |
| `--show-prompts` | Print the resolved system prompt (including `AGENTS.md` and skills) and exit. |
| `--workspace <path>` | Set the workspace root directory. |
| `--help` | Display CLI usage and available options. |

## Core Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `HZ_MODEL` | Catalog / connected default | Override the active model ID (ignored when `--mock` is passed). |
| `HZ_KERNEL_PIN` | `auto` | Kernel binary SHA-256 pin mode: `auto` (refuses `trusted` when unpinned), `require` (fail hard on missing pin), or `off` (explicit unpinned local dev). |
| `HZ_KERNEL_SHA256` | Manifest (`kernel/kernel.sha256`) | Expected 64-hex SHA-256 digest for the Rust `hz-kernel` binary. |
| `HZ_VERBOSE_NOTICES` | `0` | Show suppressed runtime and kernel diagnostic notices in the TUI (`HZ_DEBUG=1` also enables them). |
| `HZ_MARKDOWN_TRANSCRIPT` | `1` | Write Markdown session transcripts to `.hz/state/transcripts/`. Set `0` to disable. |
| `HZ_TODO_DURABLE` | `0` | Persist `todo` checklists across turns/restarts when set to `1`. |
| `HZ_EFFECT_HOST_KERNEL` | `require` (when kernel present) | EffectHost kernel enforcement mode. |
| `HZ_EFFECT_RECONCILE_BLOCK` | `resource` | Effect-reconcile mutating block policy when EffectHost is active. |
| `HZ_MCP_LIST_CHANGED_POLL_MS` | `500` | Interval (ms) for polling MCP `list_changed` updates (`0` to disable). |

## Provider API Key Variables

Set whichever provider key matches your chosen model (or configure via `/connect`):

- `OPENAI_API_KEY`
- `ANTHROPIC_API_KEY`
- `GEMINI_API_KEY`
- `NVIDIA_API_KEY`
- `OPENROUTER_API_KEY`
- `GROQ_API_KEY`
