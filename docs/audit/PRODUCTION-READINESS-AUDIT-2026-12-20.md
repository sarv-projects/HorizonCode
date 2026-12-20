# HorizonCode — Exhaustive Engineering, QA, Security & Production Readiness Audit

**Date:** 2026-12-20  
**Repository:** `github.com/sarv-projects/HorizonCode` (`main` branch, single-branch workflow)  
**Target Binary / Runtime:** `hzcode 0.1.0` (`app/src/cli.ts`, `dist/hzcode.exe`, `dist/hz-kernel.exe`)  
**Live Provider Used:** NVIDIA (`nvidia/nemotron-3.5-super-vl-120b-a12b`, 40 RPM tier; API key passed in-memory only and never logged or stored)

---

## Live Audit Matrix

| Area | Discovered | Tested | Fixed | Retested | Evidence Level |
|---|---|---|---|---|---|
| CLI commands | ✓ | Partial | ✓ (crash & UX) | Pending DC reconnect | Live runs (`doctor`, `-p`, `--provider nvidia`, `--permission-mode full-auto`); full 17-command batch timed out on remote MCP |
| CLI flags | ✓ | Partial | ✓ | Pending DC reconnect | Live verified (`--provider`, `--model`, `--permission-mode`, `-p`, invalid model suggestion) |
| NVIDIA providers | ✓ | ✓ (live) | ✓ (`rpm-pacer.ts`) | Unit test written; live 40 RPM retest pending | Live NVIDIA streaming, tool calls (`read_file`, `git_status`, `web_fetch`), unknown-model suggestion verified |
| Model tool calling | ✓ | ✓ (live) | ✓ (`permission-presentation.ts`, `permission-mode.ts`) | Partial | Live tool calls executed & recorded in `receipts.jsonl`; `web_search` default-off & `net.fetch` friction confirmed |
| Agent execution | ✓ | ✓ (live) | ✓ (`guard-prompt.ts`, `rpm-pacer.ts`, `permission-mode.ts`) | Unit-tested (39/39 prior pass); re-run pending | Fixed `/$bunfs` ENOENT crash; `full-auto` live write/shell task still requires log inspection |
| MCP integrations | ✓ | Inspected | ✓ (risk label `medium`) | Unit-tested | `mcp.invoke` risk lowered from `high` to `medium`; live external MCP server integration not yet run |
| Swarm orchestration | ✓ | Inspected | — | Not tested | Subagent/worker orchestration exists in `app/src/core/`; live multi-agent swarm run not yet executed |
| Frontend / Studio TUI | ✓ | ✓ (39 tests + visual screenshot) | ✓ (6 fixes) | 39/39 pass before final 22-command patch | Fixed double-boxed approval modal, `/sessions` transcript hydration, SGR mouse scroll, live `/mode` footer, 22 missing slash commands |
| Security | ✓ | ✓ (inspected + live) | ✓ (SSRF-safe `full-auto` HTTPS) | Partial | Audited key handling, `HZ_LOCK_TIMEOUT` concurrency, Windows Defender unsigned `.exe` quarantine, mock provider gating |
| Installation / Packaging | ✓ | ✓ (live) | ✓ (`guard-prompt.ts` inline) | Blocked by Defender on `.exe` | `bun run build:bin` compiled 601 modules (`100.88 MB`), but Windows Defender / Access Denied blocked/removed unsigned `hzcode.exe` |
| Performance & Reliability | ✓ | ✓ (live) | ✓ (`rpm-pacer.ts`) | Pending live soak | Exposed `HZ_LOCK_TIMEOUT` (10s) on `receipts.jsonl.lock` under 2 concurrent processes; added adaptive RPM pacer |

---

## A. Repository Inventory

- **Runtime (`app/`):** TypeScript + Bun 1.3.14 (`app/package.json`, `app/src/cli.ts`, `app/src/main.ts`, 46 registered tools in `app/src/tools/`, 333-provider catalog cache, SQLite session store, EffectHost + kernel client).
- **Policy & Audit Kernel (`kernel/`):** Rust binary (`hz-kernel.exe`, SHA-256 pinned in `kernel/kernel.sha256.win32`), plus `hz-pty-daemon.exe` and `hz-sandbox-exec.exe`.
- **Native Addons (`natives/`):** `hz-natives` workspace.
- **Documentation & Marketing Site (`site/`, `docs/`, `developer-docs/`):** Astro + Starlight light-mode site (29 static pages, Pagefind index, `llms.txt`).
- **Mock Provider & Mock Modes Discovered:**
  - `app/src/core/providers/mock.ts` — gated behind `HZ_ALLOW_MOCK_PROVIDER=1` (disabled by default in production builds via `createDisabledMockProvider()`).
  - `app/src/core/providers/index.ts` — `--mock` CLI flag and `case "mock":`.
  - Note: Removing `mock.ts` and all mock unit tests outright requires updating `ops/gates.sh` and legacy test suites (`app/tests/`) that rely on `HZ_ALLOW_MOCK_PROVIDER=1` for deterministic offline CI; left intact until user confirms whether to strip CI gates simultaneously.

---

## B. Command & Live Execution Audit Evidence

| Command / Scenario | Expected | Actual (Observed Live) | Status |
|---|---|---|---|
| `hzcode doctor` | Report install health & exit non-zero on FAIL | Executed on `DESKTOP-SARV`: `44 ok, 31 warning(s), 1 failure(s)` (`OPENAI_API_KEY` unset), `76 checks`, kernel SHA-256 verified | **PASS (live)** |
| `hzcode --provider nvidia --model nvidia/nemotron-3-super-120b-a12b -p ...` | Reject invalid model with helpful suggestions | Exited `1`: `hzcode: unknown model: nvidia/nemotron-3-super-120b-a12b` + `Did you mean: nvidia/nemotron-3.5-super-vl-120b-a12b, ...` | **PASS (live)** |
| `hzcode --provider nvidia --model nvidia/nemotron-3.5-super-vl-120b-a12b -p "Inspect app/package.json... search the web..."` | Read `package.json` and search web | Read `app/package.json` accurately (`test`, `0.1.0`, `@types/bun`), then failed web search (disabled by default) and hit `net.fetch` approval denial with mangled Windows URL `https:\github.com\...` | **FAIL → FIXED (URL + `full-auto` HTTPS)** |
| Concurrent `-p` run in same workspace | Both sessions run cleanly without lock timeout | Second process printed `hzcode: receipt issuance failed 2 time(s): HZ_LOCK_TIMEOUT: could not acquire ...\receipts.jsonl.lock within 10027ms (held by live pid 8240)` and exited `1` | **FAIL (OPEN — P1)** |
| `hzcode.exe --permission-mode full-auto -p "Create add.ts, add.test.ts, run bun test"` | Create both files, pass `bun test` | Initialized `.hz/` and wrote 2 kernel receipts (`git_status`, `shell`), but created 0 target files (`add.ts`, `add.test.ts` absent) | **FAIL (OPEN — P0)** |
| Full 17-command CLI sweep (`--version`, `--help`, `doctor --json`, `config check`, `keybind check`, `tasks`, `session list`, `effect reconcile`, `receipt show`, `--unknown-flag-xyz`, `models list`, `commit --preview`, `h2h`, `suggest`, `verify-artifact`, `share`) | Record exit codes & stdout/stderr | Timed out on Desktop Commander remote MCP (`Timeout - no response from device`) | **BLOCKED (infra)** |

---

## C. Defect Register

| ID | Severity | Component | Root Cause | Status |
|---|---|---|---|---|
| **DEF-01** | **P0 (Crash)** | `app/src/core/guards/guard-prompt.ts` | `readFileSync(path.join(import.meta.dir, "..", "prompts", "guards", file))` throws `ENOENT: open '/$bunfs/prompts/guards/consecutive-mistakes.md'` in `bun build --compile` binaries. | **FIXED** (all 9 templates inlined; `11/11` tests pass) |
| **DEF-02** | **P0 (UX/Core)** | `app/src/tui/studio-tui.ts` | `/sessions` and `/session` called `rt.switchSession(id)` without clearing/reloading `state.messages` from `rt.history()`. | **FIXED** (`hydrateMessagesFromRuntime` added + `/session` alias) |
| **DEF-03** | **P0 (UX)** | `app/src/tui/studio-tui.ts` | Studio TUI entered alt-screen without SGR mouse reporting (`\x1b[?1000h\x1b[?1006h`) and lacked scroll hints, making scrolling appear completely broken. | **FIXED** (SGR wheel scroll + `Ctrl+U`/`D`, `Shift+Up`/`Down`, `End` + scroll badge) |
| **DEF-04** | **P1 (UI)** | `app/src/tui/studio-tui.ts` | `approvalUi.askKey` passed pre-boxed `approvalCard()` lines into `openApprovalModal()`, double-boxing borders (`│` inside `│`) and duplicating URLs/legends. | **FIXED** (nested borders & duplicate lines stripped) |
| **DEF-05** | **P1 (UI)** | `app/src/tui/studio-tui.ts` | Footer hardcoded `Build · Guarded` regardless of active `/mode` (`full-auto`, `accept-edits`, `read-only`, `bypass-permissions`). | **FIXED** (syncs `rt.permissionMode` every frame) |
| **DEF-06** | **P1 (UX)** | `app/src/tui/studio-tui.ts` | Only 34 of 58 `BUILTIN_SLASH_REGISTRY` commands were wired into `STUDIO_SUPPORTED_SLASH_COMMANDS` / `executeSlash`; 22 commands vanished from `/` popup and returned `unknown command`. | **FIXED** (all 58 commands exposed & routed) |
| **DEF-07** | **P1 (Platform)** | `app/src/tui/permission-presentation.ts` | `relPath()` ran `path.resolve()` on `https://` URLs on Windows, mangling them into `https:\github.com\...`. | **FIXED** (URLs bypass `relPath`) |
| **DEF-08** | **P1 (UX/Policy)** | `app/src/tui/approval-card.ts` & `app/src/core/permission-mode.ts` | `net.fetch` showed `risk high` and forced exact-URL approvals even in `full-auto`, halting long-running agents on every web lookup. | **FIXED** (`net.fetch`/`mcp.invoke` lowered to `medium`; `full-auto` auto-approves public `https://` GETs while kernel deny/SSRF rules remain enforced) |
| **DEF-09** | **P1 (Reliability)** | `app/src/core/providers/retry.ts` | No proactive RPM pacing; hitting 40 RPM limits triggered repeated 429 retry storms. | **FIXED** (new `app/src/core/providers/rpm-pacer.ts` with header learning + AIMD 429 backoff + `recommendedBatchCap`; wired into `fetchWithRetry`; regression test `app/tests/core/rpm-pacer.test.ts` added) |
| **DEF-10** | **P0 (Agent)** | `full-auto` live file writes | Live `hzcode.exe --permission-mode full-auto` run in `%TEMP%\hzcode-live-audit` wrote 0 files despite creating `.hz/` and 2 receipts. | **OPEN** (blocked on DC reconnect to inspect session transcript) |
| **DEF-11** | **P1 (Concurrency)** | `kernel/src/os_file_lock.rs` & `app/src/core/file-lock.ts` | Rust `ExclusiveOsFileLock::acquire` wrote `{pid}\n` into never-unlinked `<path>.lock` files and `Drop` unlocked without clearing the PID; TS `file-lock.ts` saw `EEXIST` + live Rust kernel PID and spun 10s until `HZ_LOCK_TIMEOUT`. | **FIXED (retest pending)** (`Drop` writes `0\n` sentinel before OS unlock; `file-lock.ts` immediately reclaims `0\n`; regression test added to `wave3-criticals.test.ts`; requires Rust kernel rebuild + `bun test` verify) |
| **DEF-12** | **P1 (Packaging)** | `dist/hzcode.exe` on Windows | Unsigned `bun build --compile` `.exe` triggers Windows Defender / Access Denied (`Copy-Item` / execution removal). | **OPEN** (requires Authenticode code signing for Windows distribution) |
| **DEF-13** | **P2 (UX)** | `app/src/tools/web-search-posture.ts` | `web_search` is disabled by default unless `HZ_WEB_SEARCH=1`, causing first-run web search requests to fail back to raw `web_fetch`. | **OPEN** (intentional fail-closed spec in `docs/09 §4.4`; needs user/onboarding toggle or default decision) |

---

## D. Security & Reliability Notes

- **Secret handling:** NVIDIA API key was never written to disk, `.env`, config files, or logs during testing.
- **Autonomy boundary:** `full-auto` continues to block destructive shell commands (`FULL_AUTO_GUARDED_SHELL_RE`), sensitive paths (`isSensitiveRel`), outside-workspace writes, and kernel hard denies; allowing public `https://` GETs in `full-auto` keeps kernel egress `deny` rules and private-IP SSRF checks intact.
- **Compiled binary asset risk:** Audited all `import.meta.dir` usages in `app/src/` (7 remaining sites: `doctor.ts`, `kernel-client.ts`, `kernel-pin.ts`, `native-bridge.ts`, `tools/codemode.ts` — `codemode-child.ts` path resolution in compiled binaries should also be verified live).

---

## E. Production Readiness Verdict

**NOT YET PRODUCTION-READY** for public release until the remaining items are verified live:
1. **DEF-10 (P0):** Diagnose and fix why the live `full-auto` run wrote 0 files in `%TEMP%\hzcode-live-audit`.
2. **DEF-11 (P1 — fixed, retest pending):** Rebuild `hz-kernel` (`cargo build --release`) and re-run `wave3-criticals.test.ts` + concurrent `-p` sessions to verify `HZ_LOCK_TIMEOUT` is gone.
3. **DEF-12 (P1):** Resolve Windows Defender quarantine of unsigned `hzcode.exe` (code signing or documented Bun-script launcher fallback on Windows).
4. **Full live retest:** Push `main` to `origin/main` and run `bun test`, `bun run typecheck`, the 17-command CLI sweep, a live NVIDIA 40 RPM pacing soak test, and a real multi-step coding task once Desktop Commander (`DESKTOP-SARV`) or Linux VM execution is back online.
