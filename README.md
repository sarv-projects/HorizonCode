<div align="center">

# ◆ HorizonCode

**The terminal coding agent built for speed and control.**

Explore, edit, run, and verify code directly in your terminal — backed by a compiled Rust security kernel, permission modes, 46 native tools, AST/LSP code intelligence, scoped subagents, and verifiable receipts.

[Website & Docs](https://sarv-projects.github.io/HorizonCode/) · [Quickstart](#quickstart) · [Developer Docs](./developer-docs/README.md) · [`llms.txt`](https://sarv-projects.github.io/HorizonCode/llms.txt)

</div>

---

## Why HorizonCode

- **Built-in Rust security boundary** — Agent reasoning runs in TypeScript/Bun (`app/`); every file write, shell command, hook, and MCP call is checked by the compiled Rust kernel (`hz-kernel`) with strict deny rules, scoped approvals, and tamper-evident receipts.
- **Four ways to run** — Launch the scrollback-native **Terminal UI**, automate scripts and CI with **Headless `-p`**, connect editors over **ACP**, or drive interactive CLIs via PTY-backed **`shell_session`**.
- **Permission modes on tap** — Switch between `default`, `accept-edits`, `full-auto` (bounded workspace autonomy), `plan` (staged writes + read-only explore subagents), `read-only`, and `bypass-permissions` mid-session without restarting.
- **Real code intelligence** — Ranked `repo_map`, `code_navigate`, `ast_search`, `ast_edit`, `apply_patch`, symbol-graph queries, and live `lsp` diagnostics — plus `/undo` checkpoints and `jj` / `git` inspection.
- **Studio TUI power-ups** — 38+ built-in JSON themes (`/theme`, plus custom `.hz/themes/*.json`), unified `@` mention popup (files, skills, MCP), modal `/vim` composer, split-pane `/diff`, `/timeline`, `/find`, `/config`, and `/import` to migrate rules, MCP servers, and skills from Claude Code, Codex, and OpenCode.
- **Zero lock-in, zero runtime npm deps** — Connect **Anthropic, OpenAI, Azure OpenAI, Google Gemini, Google Vertex AI, Amazon Bedrock (including Bedrock Mantle), OpenRouter, Ollama**, plus **33 curated presets & 230+ models.dev providers** via `/connect` (API keys, built-in OAuth/Device Flow with OS keyring storage, or OpenCode Free models), or test offline with `HZ_ALLOW_MOCK_PROVIDER=1 hzcode --mock` (gated for offline demos/tests).

---

## Quickstart

**Requirements:** [Bun](https://bun.sh) (`1.3+`) and [Rust](https://rustup.rs) (`1.92+`).

```bash
git clone https://github.com/sarv-projects/HorizonCode.git
cd HorizonCode
(cd kernel && cargo build --release --locked)
(cd app && bun install)
```

Launch the interactive TUI:

```bash
bun --no-env-file run app/src/main.ts
```

Or run a zero-key smoke test with the built-in mock provider (gated for offline demos/tests):

```bash
HZ_ALLOW_MOCK_PROVIDER=1 bun --no-env-file run app/src/main.ts --mock -p "Map this repository and summarize key entrypoints"
```

---

## Architecture

```text
  Terminal TUI · Headless (-p) · ACP Server · Web Inspector
                             │
                             ▼
               TypeScript / Bun Agent Runtime
         (loop, tool-input repair, subagents, Code Mode)
                             │
                   NDJSON Guard G1 Boundary
                             ▼
                  hz-kernel (Rust EffectHost)
          (policy, egress, leases, SQLite barriers)
                             │
                             ▼
          Hash-Chained Receipts (.hz/state/kernel/)
```

---

## Everyday Workflows

| Task | Command |
| --- | --- |
| Interactive TUI | `bun --no-env-file run app/src/main.ts` |
| Read-only CI diff review | `git diff origin/main...HEAD \| bun --no-env-file run app/src/main.ts --permission-mode plan -p "Review for security issues"` |
| Switch model or connect API key | `/model` or `/connect` inside the TUI |
| Switch permission mode | `/mode default`, `/mode plan`, `/mode accept-edits`, `/mode full-auto`, `/mode read-only`, `/mode bypass-permissions` |
| Reconcile kernel receipt latch | `/unknown reconcile --probe` |
| Undo last workspace edit | `/undo` |
| Inspect loaded prompt & `AGENTS.md` | `bun --no-env-file run app/src/main.ts --show-prompts` |

---

## Project Instructions & Extensibility

- **Instruction files**: Automatically discovers root and nested `AGENTS.md` (and `AGENTS.override.md`), plus peer repo conventions (`CLAUDE.md`, `GEMINI.md`, `CONVENTIONS.md`, `.cursorrules`, `.windsurfrules`).
- **MCP & Skills**: Connect external Model Context Protocol servers, `hooks.json`, and slash-invoked skills.
- **AI-Native Docs**: Full documentation is published at [sarv-projects.github.io/HorizonCode](https://sarv-projects.github.io/HorizonCode/), with machine-readable [`llms.txt`](https://sarv-projects.github.io/HorizonCode/llms.txt) and [`llms-full.txt`](https://sarv-projects.github.io/HorizonCode/llms-full.txt).

---

## Development & Verification

```bash
# Typecheck and test the TypeScript runtime
cd app && bun run typecheck && bun test

# Test and build the Rust EffectHost kernel
cd kernel && cargo test --locked && cargo build --release --locked

# Build the documentation site locally
cd site && bun install && bun run build
```

For contributor architecture contracts and subsystem specifications, see [`developer-docs/README.md`](./developer-docs/README.md).

## License & Notice

Licensed under the [Apache License, Version 2.0](./LICENSE) (Apache-2.0). See [NOTICE](./NOTICE) for third-party attributions.
