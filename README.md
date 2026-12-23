<div align="center">

# ◆ HorizonCode (`hzcode`)

**The coding agent that can't act without a signed receipt.**

*Pre-release `v0.1.0` · Reasoning in TypeScript (`Bun 1.3+`), enforcement in a SHA-256-pinned Rust kernel (`hz-kernel`, 26 RPCs) · `Apache-2.0`*

[**Website & Docs**](https://sarv-projects.github.io/HorizonCode/) · [**Why Not Alternatives?**](#why-horizoncode) · [**Quickstart**](#quickstart) · [**Workflows**](#everyday-workflows) · [**Security & Known Gaps**](#security-posture--transparency) · [**Roadmap**](#roadmap) · [**`llms.txt`**](https://sarv-projects.github.io/HorizonCode/llms.txt)

</div>

---

## Why HorizonCode

Most coding agents keep policy checks inside the same JavaScript or Python process as the LLM loop. HorizonCode splits the architecture into two strict layers:

- **Reasoning in TypeScript (`app/`)** — Zero runtime npm dependencies on Bun 1.3+. Fast streaming Studio TUI, 46 statically registered tools, PageRank `repo_map`, AST/LSP navigation, Code Mode VM scripting, orchestrator + scoped subagents, MCP, and ACP v2 editor integration.
- **Enforcement in Rust (`kernel/`)** — A compiled, SHA-256-pinned security kernel (`hz-kernel`, 26 RPCs) that mediates file writes, command approvals, Ed25519 human-signed capability leases, canonical workspace confinement (including Windows DOS-device and alternate data stream guards), and tamper-evident hash-chained receipts.

| Capability | Claude Code / Codex / OpenCode | HorizonCode (`hzcode` v0.1.0 pre-release) |
| --- | --- | --- |
| **Security Boundary** | In-process prompt/regex checks | Out-of-process compiled Rust kernel (`hz-kernel`) with SHA-256 binary pin |
| **Approval Authority** | Ephemeral UI booleans | Cryptographic Ed25519 human-signed leases + 6 permission modes |
| **Audit & Replay** | Plain-text chat logs | Hash-chained receipts (`hzcode session verify`), offline HTML replay (`hzcode share`) |
| **Long-Horizon & Delegation** | Single loop or vendor-hosted | Orchestrator + scoped subagents (`spawn_subagent`), isolated git worktrees, ACP v2 editor server |
| **Code Intelligence** | Basic grep + file read | Native Rust PageRank `repo_map`, AST search/edit, LSP diagnostics, PTY shell |
| **Switching & Pipe Workflows** | Manual setup per tool | `/import` from Claude Code, Codex, and OpenCode + `git diff \| hzcode -p` |
| **Model Flexibility** | Vendor lock-in or curated list | Bring your own key (zero markup): Anthropic, OpenAI, Gemini, NVIDIA NIM, Copilot, Bedrock, Vertex, OpenRouter, or local Ollama |

---

## Four Surfaces, One Runtime

| Surface | Command | Best For |
| --- | --- | --- |
| **Studio TUI** *(default)* | `hzcode` | Full-canvas terminal workspace with live `/diff`, `/timeline` rewind, `/find`, SGR mouse scroll, `/model` switching, and 34 built-in JSON theme presets |
| **Scrollback TUI** | `hzcode --minimal` | Lightweight native terminal scrollback (`--scrollback` / `HZ_TUI_MODE=scrollback`) for direct copy-paste in your shell |
| **Headless & CI** | `hzcode -p "..."` | Unix pipelines (`git diff \| hzcode -p ...`), scheduled checks, and `--output-format json\|stream-json` |
| **Editor & RPC Protocols** | `hzcode acp` / `hzcode serve` | Zed, JetBrains, VS Code, Neovim (ACP v2) and custom NDJSON JSON-RPC clients |

---

## Everyday Workflows

```bash
# 1. Pipe a git diff into a read-only security & regression audit
git diff origin/main...HEAD | hzcode --permission-mode plan \
  -p "Review this diff for regressions, missing tests, and security issues"

# 2. Hand off a bounded multi-step task with automatic workspace writes & tests
hzcode --permission-mode full-auto \
  -p "Add input validation to the auth handler, write unit tests, and run bun test"

# 3. Isolate a risky refactor in its own git worktree
hzcode --worktree refactor-auth

# 4. Resume your previous session, verify receipts, and export an offline replay
hzcode --continue
hzcode session verify <session-id>
hzcode share <session-id>
```

Inside the interactive TUI, slash commands give you instant control:

- **`/mode`** — Switch between all 6 permission modes: `default`, `plan`, `accept-edits`, `full-auto`, `read-only`, and `bypass-permissions`.
- **`/import`** — Idempotently migrate project rules, MCP servers, and skills from existing Claude Code, Codex, or OpenCode setups.
- **`/model` & `/connect`** — Fuzzy-filter models across Connected, Free, and All scopes; connect Anthropic, OpenAI, Gemini, NVIDIA NIM, GitHub Copilot (Device Flow), Bedrock, Vertex AI, OpenRouter, or local Ollama.
- **`/diff`, `/timeline`, `/find`, `/rewind`** — Inspect unified diffs, rewind or fork turns, search transcripts, or revert edits.
- **`/theme`, `/vim`, `/config`** — Switch among 34 built-in JSON theme presets (plus `.hz/themes/*.json`) or toggle modal Vim composer mode.

---

## Quickstart (Pre-Release `v0.1.0`)

### Build & Install Locally (Recommended during pre-release)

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

*(Hosted one-line installers `install.sh` and `install.ps1` are also available on the [Install page](https://sarv-projects.github.io/HorizonCode/install/). Note: without a compiled `hz-kernel` binary, HorizonCode fails closed to `read-only` mode unless `--allow-untrusted` is explicitly passed.)*

### Verify & Connect a Provider

HorizonCode never auto-loads untrusted `.env` files from cloned repositories. Store credentials safely in your OS keyring (`0600` local fallback):

```bash
hzcode --version   # Verify standalone binary
hzcode doctor      # Verify Rust kernel SHA-256 pin & host sandbox health
hzcode login       # Connect OpenAI, Anthropic, Gemini, NVIDIA NIM, Copilot, or Ollama
hzcode             # Launch the interactive Studio TUI
```

---

## Architecture

```text
  Studio TUI · Scrollback (--minimal) · Headless (-p) · ACP v2 Server
                                  │
                                  ▼
                   TypeScript / Bun Agent Runtime
      (loop, 46 tools, InstructionBlobStore, subagents, Code Mode)
                                  │
                        NDJSON Guard G1 Boundary
                                  ▼
                     hz-kernel (Rust EffectHost)
             (26 RPCs, Ed25519 leases, path guards, SQLite)
                                  │
                                  ▼
            Hash-Chained Receipts (.hz/state/kernel/)
```

---

## Security Posture & Transparency

We report exact capabilities and current gaps openly instead of claiming blanket sandboxing:

- **Enforced by `hz-kernel` (Rust):** Binary SHA-256 pinning (`HZ_KERNEL_PIN=auto`), canonical workspace path confinement (including Windows DOS-device and alternate data stream guards), Ed25519 human-signed capability leases, kernel-owned SQLite session storage, fail-closed `read-only` narrowing when `hz-kernel` is missing/untrusted, and tamper-evident hash-chained receipts.
- **Explicitly Advisory Today:** Shell network egress is currently **`egress:advisory`** (observed and surfaced in the status bar and `hzcode doctor`, not kernel-enforced). Native Windows relies on Job Objects for process-tree teardown rather than Linux Landlock/seccomp or macOS Seatbelt.
- **Release Status:** HorizonCode is **pre-release (`v0.1.0`)** under the [Apache-2.0 License](./LICENSE) (see [NOTICE](./NOTICE)).

---

## Roadmap

Shipped in `v0.1.0` today: out-of-process Rust `hz-kernel`, Ed25519 leases, hash-chained receipts, 6 permission modes, 46 tools, orchestrator + scoped subagents, git worktrees, ACP v2 editor server, `/import` migration, and Studio/Scrollback TUIs.

Tracked next on the public roadmap (not yet shipped):
- **Side-panel repository explorer & inline file editor** inside the Studio TUI.
- **Kernel-enforced shell network egress** (Linux `netns` routing to upgrade `egress:advisory` to `egress:enforced`).
- **Signed release binaries** (Authenticode signing for Windows `hzcode.exe` and notarized macOS builds).
- **Multi-agent swarm benchmarks** and published side-by-side verification suites.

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
