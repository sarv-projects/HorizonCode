# Stop-of-Day Inventory — 2026-12-15 (Rulings 1400–1402)

> **Status:** Working tree through ruling **1402** (`docs/28-implementation-status.md` §3). **Goal: NOT COMPLETE** (P0-1…4 release bars remain OPEN; root `LICENSE` deferred; never claim shell-net `enforced`).

## 1. Completed Today (Superset Digest Waves 1–5)

1. **Reference Repository Audit (`repo_take/`):** Inspected and cross-analyzed `opencode` (`8ee343a5`), `oh-my-pi` (`f5dd0e5`), `codex` (`74d685f`), `grok-build` (`2bdd1d6`), `aider` (`5dc9490`), and `deepseek-harness` (`session-stats` + `repeat-tool-reminder`), digesting capabilities natively into HorizonCode's zero-dep Bun/TS runtime and single `hz-kernel` authority plane.
2. **Wave 1 — Provider Lifecycle & Input Repair (`1401`):**
   - `app/src/core/providers/timeout.ts`: model-family reasoning timeout budgets (600s / 900s / 1200s).
   - `app/src/core/providers/failure-codes.ts`: expanded Z.ai / Cloudflare / DeepInfra / Novita / TGI / Google error & media-limit taxonomy.
   - `app/src/core/tool-input-repair.ts`: deterministic schema-driven coercion, cross-harness alias resolution (`read_file` → `read`, `bash` → `shell`, `workdir` → `cwd`, etc.), and `<tool-repair>` feedback note.
   - `app/src/core/session-run-coordinator.ts`: per-session doorbell serializer with `AbortSignal` interrupt support.
3. **Wave 2 — MCP Resilience & Code Mode (`1401`):**
   - `app/src/core/mcp/resilience.ts`: split drop (1s→10s) vs. cold-start (4×) backoff, canonical `savedMcpToolsKey`, and 30-day TTL `McpResilienceCache`.
   - `app/src/tools/codemode-stubs.ts`: output schemas for code-intel/git/jj tools, `eraseTypeScriptForCodemode` (`Bun.Transpiler`), `CODEMODE_REPL_EMPTY_NOTICE`, and revisioned `createCodemodeCatalogSnapshot`.
4. **Wave 3 — Code Intelligence, Jujutsu VCS & Hunk Attribution (`1401`):**
   - `app/src/tools/symbol-graph.ts`: `exportsOfFile`, `referencesOfFile`, ranked `searchSymbols`, and transitive `symbolBlastRadius`.
   - `app/src/tools/jj-read.ts`: deferred read-only `jj_status`, `jj_diff`, `jj_log` routed through `spawnOwned` + `fs.read` guard, registered in `app/src/tools/index.ts` and snapshotted in `app/tests/fixtures/tool-schemas.json` (**44** total statically registered tools).
   - `app/src/tui/hunk-review.ts`: `agent` / `external` / `mixed` hunk attribution (`attributeHunksFromPaths`, `filterHunksBySource`, `acceptAgentHunksOnly`, `[agent]`/`[ext]`/`[mix]` badges).
5. **Wave 4 — AX-Tree CDP & DeepSeek-Inspired Loop Monitor (`1401`):**
   - `app/src/core/browser-cdp.ts`: `compactAccessibilityNodes`, `readAccessibilityTree`, `diffAccessibilityTrees`, `cdpEvalJs`, `cdpClickRef`.
   - `app/src/core/loop-monitor.ts`: `AgentLoopMonitor` / `createAgentLoopMonitor` tracking TTFT, decode tok/s, prototype-safe `Object.hasOwn` tool timing, escalating `[3, 5, 8]` repeat-tool reminders, and `formatStatusLine()`.
6. **Wave 5 — Live Runtime Wiring, `.env` Defaults & Documentation Refresh (`1402`):**
   - Wired `repairToolInput` + `prependToolRepairNote` into `app/src/core/loop.ts` (`runToolCall` strictly before guard admission and receipt digesting).
   - Wired `AgentLoopMonitor` into `runTurn` (`onStepStart`, `onFirstToken`, `onAssistantMessage`, `onToolCall`, `onToolResult`, `onStepEnd`), emitting `[loop-monitor]` notice before `turn.done`.
   - Wired `eraseTypeScriptForCodemode` and `CODEMODE_REPL_EMPTY_NOTICE` into `app/src/tools/codemode.ts`.
   - Updated `.env` defaults to `HZ_PROVIDER=nvidia`, `HZ_MODEL=minimaxai/minimax-m3.1-flash`, `HZ_CHECK_MODEL_EXISTS=0`.
   - Rewrote `README.md` from a product POV and synced `CURRENT_RUN.md`, `AGENTS.md`, `docs/28-implementation-status.md`, `docs/00-index.md`, `docs/AGENT-DOC-NAVIGATION.md`, `docs/GOAL-PROGRESS.md`, `docs/FULL-BACKLOG-2026-11-13.md`, `docs/33-handoff.md`, `docs/08-runtime.md`, `docs/09-tools.md`, `docs/13-tui.md`, and `docs/30-steal-list.md`.

## 2. Measured Verification (2026-12-15, Windows `DESKTOP-SARV`, Bun `1.3.14`)

- **Tree counts:** `610` TS source files (`app/src`), `878` TS test files (`app/tests`), `52` Rust source files (`kernel/src`), `44` statically registered tools, `0` runtime npm dependencies.
- **`bun run typecheck`:** 0 errors (exit 0).
- **Waves 1–5 + regression suites (13 files):** **81 pass, 0 fail** (836 assertions), including `wave5-runtime-wiring.test.ts`, `tool-schema-snapshot.test.ts` (5/5), and `doc-ruling-consistency.test.ts` (9/9, ceiling **1402**).
- **`hzcode doctor`:** **41 ok, 35 warnings, 0 failures**; trusted `hz-kernel.exe` (`40 checks, 1 skipped`).
- **Live headless run (no `--provider`/`--model` flags):** Exit 0; `[loop-monitor] turns=1 steps=2 tools=2(err=0) llm=9973ms tool=5447ms avgTtft=1724ms decode=45.1tok/s`.
- **Live interactive TUI run (no `--provider`/`--model` flags):** Verified live `read` on `jj-read.ts` (`r#39`); `[loop-monitor] turns=1 steps=2 tools=1(err=0) llm=8833ms tool=1361ms avgTtft=1780ms decode=25.6tok/s`; clean exit.

## 3. Remaining Open Release Bars

- **P0-1:** SessionStore SQLite OwnerLog, real Windows ConPTY OwnerLog, full MCP live push subscriptions, remaining ambient spine writers.
- **P0-2:** Full postimage / historical replay for shell pipe-stage→stdin and arbitrary FS/net effects.
- **P0-3:** Full cross-process kernel R170 barrier.
- **P0-4:** Product routed egress / TLS MITM proof (never claim shell-net `enforced`).
- **Governance:** Root `LICENSE` choice (owner decision) and full `bash ops/gates.sh` Linux release re-run.
