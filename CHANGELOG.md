# Changelog

All notable changes to HorizonCode (`hzcode`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **2026-12-20 Runtime, Provider & Windows Hardening (Audit Batches 1–15):**
  - **Provider Resilience & Wire Safety:** Google Vertex AI `global` endpoint 404 fallback, Google RPC `RetryInfo` retry-hint parsing, Anthropic rejected-beta header strip-and-retry, OpenAI in-band SSE error handling, SSE idle/stall watchdogs (`sse-watchdog.ts`), UTF-16 lone-surrogate wire sanitization (`wire-sanitize.ts`), `api-normalize` tool-call ID repair, and XML `arg_key` spill/healing.
  - **Tool & Shell Safety:** Destructive critical-bash escalation (`bash-hardening.ts`), `safe-git` environment/flag hardening, `glob` `root_guard` depth capping for broad OS/home roots, `web_fetch` SSRF/DNS hardening, MCP schema quarantine (`mcp/schema-quarantine.ts`), repeat-read loop guard (`repeat-read-guard.ts`), `.ipynb` notebook codec, streaming output elision, and `DateCwdReminderInjector`.
  - **Session, Concurrency & Windows Reliability:** Windows antivirus/indexer `EACCES`/`EBUSY`/`EPERM` file-operation retry wrapper (`win-fs-retry.ts`), atomic session transfer (`session-transfer.ts`), `YieldQueue`, `ApprovalJournal`, `AbortableSemaphore`, `PIIVault` HMAC secret obfuscation + history secret filtering, orphan cleanup, and prompt-cache warming.
- Standalone single-file `hzcode` binary build pipelines (`ops/build-binary.sh`, `ops/build-binary.ps1`) and one-command hosted installers (`install.sh` / `install.ps1`) with automatic `PATH` configuration.
- Interactive arrow-key fuzzy-search command palette (`/`) and 3-way scoped model picker (`connected` / `free` / `all` via `Tab`).
- Enterprise managed policy governance (`hzManagedPolicy`) with wildcard provider, model, tool, and MCP rules plus `{identity:<id>}` shared authentication headers.
- JSON Schema export (`config.json`) for editor autocompletion and validation of `.hz/hzcode.json`.
- Expanded Astro + Starlight documentation site with `/llms.txt`, `/llms-full.txt`, and raw `.md` mirrors.
- Zed editor ACP v2 extension manifest (`extensions/zed/extension.toml`).

### Changed
- Runtime model catalog distribution now ships the curated boot floor (`models-dev.curated.json`) and fetches the full provider catalog on demand via `hzcode models refresh`.
- Cleaned repository root and `.gitignore` to keep internal workspace logs out of public source control.

### Fixed
- **2026-12-21 Audit pass (OpenCode port waves 1–4 review):**
  - `model-fallback`: abort/iterator cleanup on early exit; TS2367 narrowing error fixed so `tsc --noEmit` is clean again.
  - Ollama: a fired request/stream deadline is reported as a typed timeout instead of a user abort.
  - Spill retention: the 7-day sweep runs only on the ambient spill path; the kernel-routed writer no longer does ambient deletes under EffectHost.
  - Signals: interactive TUIs keep sole ownership of SIGHUP (terminal restore, exit 129); the new TTY SIGHUP→SIGTERM forward applies to non-interactive modes only.
  - Markdown streaming holds partial flushes at `$`, so streamed inline math renders like completed lines.
  - Tests aligned with shipped behavior: fail-closed file lock (6f88da1), `--mock` hidden from `--help` (ruling 1403), fast backoff in the Anthropic 429 test.
- **2026-12-20 Codebase Audit Fixes:**
  - Refreshed `kernel/kernel.sha256.win32` to match the rebuilt Windows release `hz-kernel.exe` so trusted-mode kernel verification passes cleanly on Windows.
  - Normalized Windows path separators (`\`) to POSIX `/` in `tools/glob.ts` and aligned Rust fast-path `broadRoot` / `excludeGlob` filtering with the JS fallback.
  - Caught asynchronous Bun `FileSink` `EOF`/`EPIPE` rejections in `tools/ignore.ts` (`git check-ignore --stdin`) when `git` exits before draining large path lists.
  - Deduplicated `stripInvisibleUnicode` (`tools/codemode-mcp-fs.ts` → `core/distill-sanitize.ts`) and `trimHistory` (`core/loop.ts` → `core/loop-compaction.ts`).
  - Cleared all Clippy warnings across `hz-pty-daemon`, `hz-sandbox-exec`, `kernel/tests/sandbox_exec.rs`, `kernel/src/egress_tls_peek.rs`, and `kernel/src/fs_delta_observe.rs` (explicit `.truncate(false)` in `in_kernel_touch`).
- Prevented `~/.hzcode/env` from emitting a false workspace-containment warning when launching `hzcode` from `$HOME`.
- Fixed Windows `bun build --compile` EPERM errors when building standalone `hzcode.exe` binaries.
- Silenced Rust release build compiler warnings across `hz-kernel` and `hz-pty-daemon`.
