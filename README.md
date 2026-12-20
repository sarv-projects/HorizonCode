<div align="center">

# ◆ HorizonCode (`hzcode`)

**The local, terminal-first AI coding agent with a compiled Rust security kernel, Ed25519 human-signed leases, and verifiable hash-chained receipts.**

`Apache-2.0` · `Rust 1.92+ Kernel (25 RPCs)` · `Bun 1.3+ Runtime` · `46 Built-in Tools` · `Zero Runtime npm Deps`

[**Website & Docs**](https://sarv-projects.github.io/HorizonCode/) · [**Quickstart**](#quickstart) · [**Workflows**](#everyday-workflows) · [**Security**](#security-posture--transparency) · [**Developer Docs**](./developer-docs/README.md) · [**`llms.txt`**](https://sarv-projects.github.io/HorizonCode/llms.txt)

</div>

---

## Why HorizonCode

Most coding agents keep policy enforcement inside the same JavaScript or Python process as the LLM loop. HorizonCode splits the architecture into two strict layers:

- **Reasoning in TypeScript (`app/`)** — Zero runtime npm dependencies on Bun 1.3+. Fast streaming TUI, 46 statically registered tools, PageRank repository mapping, AST/LSP navigation, Code Mode VM scripting, scoped subagents, MCP, and ACP v2 editor integration.
- **Enforcement in Rust (`kernel/`)** — A compiled, SHA-256-pinned security kernel (`hz-kernel`, 25 RPCs) that mediates file writes, command approvals, Ed25519 human-signed capability leases, workspace path confinement (including Windows DOS-device and alternate data stream guards), and tamper-evident hash-chained receipts.

| Capability | Typical Terminal Coding Agents | HorizonCode (`hzcode`) |
| --- | --- | --- |
| **Security Boundary** | In-process prompt/regex checks | Out-of-process compiled Rust kernel (`hz-kernel`) with SHA-256 binary pin |
| **Approval Authority** | Ephemeral UI booleans | Cryptographic Ed25519 human-signed leases + 6 permission modes |
| **Audit & Replay** | Plain text chat logs | Hash-chained receipts (`session verify`), offline HTML replay, Markdown mirrors |
| **Prompt Cache Stability** | Mutates system prompt mid-session | `InstructionBlobStore` SHA-256 delta updates + bounded head/tail tool spilling |
| **Code Intelligence** | Basic grep + file read | PageRank `repo_map`, `code_navigate`, AST search/edit, LSP diagnostics, PTY shell |
| **Model Flexibility** | Single vendor lock-in | 8 native adapters + 33 curated presets, Vertex `global` fallback, Anthropic beta retry, UTF-16 wire sanitization, OAuth/Device Flow, OS keyring, local Ollama |
| **Runtime Resilience** | Fragile shell & file I/O | Critical-bash escalation, MCP schema quarantine, repeat-read loop guard, DNS-pinned SSRF guard, Windows AV retry, and atomic session transfer |

---

## Quickstart

### Automatic One-Command Install (Standalone Binary + Auto-PATH)

The hosted installer scripts (`install.sh` and `install.ps1` on the [Install page](https://sarv-projects.github.io/HorizonCode/)) download prebuilt standalone binaries when a release tag is published (or compile from source automatically), pin `hz-kernel`, verify SHA-256 checksums, and add `hzcode` to your `PATH`.

### Build & Install Locally (Standalone `hzcode` Binary)

**Prerequisites:** [Bun](https://bun.sh) (`1.3+`), [Rust](https://rustup.rs) (`1.92+`), and `git`.

**macOS / Linux / WSL**

```bash
git clone https://github.com/sarv-projects/HorizonCode.git
cd HorizonCode
(cd kernel && cargo build --release --locked --bin hz-kernel --bin hz-sandbox-exec --bin hz-pty-daemon)
(cd app && bun install)
bash ops/build-binary.sh && bash ops/install.sh
```

**Windows (PowerShell)**

```powershell
git clone https://github.com/sarv-projects/HorizonCode.git
cd HorizonCode
cd kernel; cargo build --release --locked --bin hz-kernel --bin hz-sandbox-exec --bin hz-pty-daemon; cd ..
cd app; bun install; cd ..
powershell -ExecutionPolicy Bypass -File ops\build-binary.ps1
powershell -ExecutionPolicy Bypass -File ops\install.ps1
```

### Verify & Connect a Provider

HorizonCode never loads untrusted `.env` files from arbitrary repositories. Store credentials safely outside your repo in the OS keyring (`0600` SQLite fallback):

```bash
hzcode --version   # Verify standalone binary
hzcode --help      # View all subcommands & flags
hzcode doctor      # Verify kernel SHA-256 pin & sandbox health
hzcode login       # Connect OpenAI, Anthropic, Gemini, Copilot, or free models
hzcode             # Launch the interactive Studio TUI
```

---

## Four Surfaces, One Runtime

| Surface | Command | Best For |
| --- | --- | --- |
| **Scrollback TUI** *(default)* | `hzcode` | Everyday coding with native terminal scrollback, folded read-only tool runs, and one-key approval cards |
| **Fullscreen Studio TUI** | `hzcode --fullscreen` | Alt-screen layout with persistent status bar, split-pane `/diff`, `/timeline`, `/find`, and 38+ themes |
| **Headless & CI** | `hzcode -p "..."` | Unix pipelines, scheduled checks, and machine-readable `--output-format json\|stream-json` |
| **Editor & RPC Protocols** | `hzcode acp` / `hzcode serve` | Zed, JetBrains, VS Code, Neovim (ACP v2) and custom NDJSON JSON-RPC clients |

---

## Everyday Workflows

```bash
# 1. Pipe a git diff into a read-only security & regression audit
git diff origin/main...HEAD | bun --no-env-file run app/src/main.ts \
  --permission-mode plan \
  -p "Review this diff for regressions, missing tests, and security issues"

# 2. Isolate a risky refactor in its own git worktree
bun --no-env-file run app/src/main.ts --worktree refactor-auth

# 3. Resume your previous session in the current repository
bun --no-env-file run app/src/main.ts --continue

# 4. Verify cryptographic receipts and export a shareable HTML replay
bun --no-env-file run app/src/main.ts session verify <session-id>
bun --no-env-file run app/src/main.ts share <session-id>
```

Inside the interactive TUI, slash commands give you instant control:

- **`/model`** — Fuzzy-filter models across **Connected**, **Free**, and **All** scopes with capability badges and favorites.
- **`/connect`** — Link OpenAI, Anthropic, Google Gemini, GitHub Copilot (Device Flow), OpenCode Free, Bedrock, Vertex AI, OpenRouter, or local Ollama.
- **`/mode`** — Switch between `default`, `plan`, `accept-edits`, `full-auto`, `read-only`, and `bypass-permissions`.
- **`/diff`**, **`/timeline`**, **`/find`**, **`/undo`** — Inspect split-pane diffs, rewind or fork turns, fuzzy-search transcripts, or revert edits.
- **`/theme`**, **`/vim`**, **`/config`** — Switch among 38+ built-in JSON themes (plus `.hz/themes/*.json`), toggle modal Vim composer mode, or edit settings.
- **`/import`** — Idempotently migrate rules, MCP servers, and skills from existing Claude Code, Codex, or OpenCode setups.

---

## Architecture

```text
  Terminal TUI · Headless (-p) · ACP Server · Web Inspector
                             │
                             ▼
               TypeScript / Bun Agent Runtime
     (loop, 46 tools, InstructionBlobStore, subagents, Code Mode)
                             │
                   NDJSON Guard G1 Boundary
                             ▼
                  hz-kernel (Rust EffectHost)
          (25 RPCs, Ed25519 leases, path guards, SQLite)
                             │
                             ▼
          Hash-Chained Receipts (.hz/state/kernel/)
```

---

## Security Posture & Transparency

- **Enforced by `hz-kernel`:** Binary SHA-256 pinning (`HZ_KERNEL_PIN=auto`), workspace path confinement (including Windows DOS-device and alternate data stream guards), Ed25519 human-signed capability leases, kernel-owned SQLite session storage, and tamper-evident hash-chained receipts.
- **Explicitly Advisory:** Shell network egress is currently **`egress:advisory`** (observed and surfaced in the status bar, not kernel-enforced). Production netns-routed egress enforcement is tracked openly on the roadmap.
- **Release Status:** HorizonCode is currently **pre-release** under the [Apache-2.0 License](./LICENSE) (see [NOTICE](./NOTICE)).

---

## Project Instructions, Extensibility & AI-Native Docs

- **Instruction files:** Automatically discovers root and nested `AGENTS.md` (and `AGENTS.override.md`), plus peer repo conventions (`CLAUDE.md`, `GEMINI.md`, `CONVENTIONS.md`, `.cursorrules`, `.windsurfrules`).
- **Configuration & Governance:** Store project settings in `.hz/hzcode.json`, `.hz/mcp.json`, `.hz/hooks.json`, `.hz/skills/`, and enterprise `hzManagedPolicy` rules.
- **AI-Native Docs:** Full documentation is published at [sarv-projects.github.io/HorizonCode](https://sarv-projects.github.io/HorizonCode/), with machine-readable [`llms.txt`](https://sarv-projects.github.io/HorizonCode/llms.txt) and [`llms-full.txt`](https://sarv-projects.github.io/HorizonCode/llms-full.txt).

---

## Development & Verification

```bash
# Typecheck and test the TypeScript runtime
(cd app && bun run typecheck && bun test)

# Test and build the Rust EffectHost kernel + dependency guardrails
(cd kernel && cargo test --locked && cargo build --release --locked)
node ops/check-rust-guardrails.mjs

# Build the documentation site locally
(cd site && bun install && bun run build)
```

For contributor architecture contracts and subsystem specifications, see [`developer-docs/README.md`](./developer-docs/README.md).

## License & Notice

Licensed under the [Apache License, Version 2.0](./LICENSE) (Apache-2.0). See [NOTICE](./NOTICE) for attribution details.
