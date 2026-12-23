# Session Lifecycle

## Workspace Scoping & Kernel-Owned SQLite

- Sessions are stored per workspace under `<workspace>/.hz/state/` in SQLite (`hzcode.db`, with legacy `.hzcode/db.sqlite` fallback) and optional Markdown transcripts (`.hz/state/transcripts/<session-id>.md`, disabled via `HZ_MARKDOWN_TRANSCRIPT=0`).
- When a trusted Rust kernel route is active under EffectHost (`app/src/core/session.ts`, wired in `app/src/core/index.ts`), `SessionStore` mutations (`createSession`, `forkSession`, `touchSession`, `appendMessage`, `deleteSession`, `repairDanglingToolCalls`, `truncateMessages`) route through the kernel `sqlite.exec` primitive (`OwnerLog`) with preimage-digest pinning, file-locked chunked batches (`<= 128` statements), and an in-memory read-through overlay (`sessionStoreMutationIsOwnerLog() === true`), avoiding ambient Bun SQLite writes.
- `/sessions` and `--resume` read from the active workspace store so sessions from one repository never leak into another.

## Turn Coordination & Compaction

- **Per-session run coordination** (`app/src/core/session-run-coordinator.ts`) serializes concurrent turn requests on the same session.
- **Compaction** (`app/src/core/compaction-*.ts`) preserves recent turns, tool outputs, and active `todo` state while summarizing older context when approaching model limits.
- **Session-scoped kernel reconciliation** (`app/src/core/session-kernel-reconcile.ts`, `effect-reconcile-probe.ts`): At turn boundaries, receipts are filtered strictly to the active session ID. Unpaired mutating receipts latch `HZ_EFFECT_RECONCILE_BLOCK=resource` until cleared via `/unknown reconcile`.

## Context Composition, Memory Lifecycle & Execution Claims

- **Message & Prompt Pipeline**: `api-normalize` normalizes provider message turns, `content-replacement` performs bounded payload substitution/spilling, `context-fragments` assembles modular system/context blocks, and the `guardian` composer formats risk-review context for `GuardGate`.
- **Memory Store Lifecycle**: Workspace memory tracks store-day decay (half-life weighting), soft-delete trash, fact supersession chains, and active `open_todos` state across turns.
- **Execution Claims & Durable Session Inbox**: `ExecutionClaimStore` tracks in-flight and completed tool/subagent execution claims so concurrent or resumed sessions do not duplicate or lose side-effect ownership. `SessionInboxStore` (`app/src/core/session-inbox.ts`, wired on `HzRuntimeImpl`) adds a durable steer-vs-queue inbox with crash-time orphan-failing of interrupted streaming tool calls, and `InstructionBlobStore` (`app/src/core/instruction-blob.ts`, hooked into `loop.ts`) hashes assembled system/context instructions (SHA-256) and emits `hz.session.instructions.updated` value deltas for prompt-cache stability.
- **Session transfer and secret redaction**: Session transfer/export paths preserve session lineage and apply the shared `maskSecrets` redactor to exported text. `SessionStore.appendMessage` redacts recognized credential shapes before durable message/FTS storage; this is best-effort pattern redaction, not a guarantee for arbitrary secrets or image/binary payloads.

## Cache-Safe Forking, Prefetch & Transcript Invariants
- **Strict Tool-Result Pairing (`session.ts`, `eval-executor.ts`, `eval-run.ts`)**: `HZ_STRICT_TOOL_PAIRING=1` (or `eval-run.ts --strict-pairing`) enables `assertStrictToolResultPairing()` to fail fast on any unpaired `tool_call` / `tool_result`.
- **Cache-Sharing Forked Agents & Away Recaps (`forked-agent.ts`, `memory/away-summary.ts`)**: `loop.ts` snapshots `CacheSafeParams` (`captureCacheSafeParams`, bounded LRU of 128 sessions) so `runForkedAgent()` (`skipCacheWrite: true` default, `canUseTool` gating) and `generateAwaySummary()` (`DEFAULT_AWAY_IDLE_MS = 15 min`, wired to `/away` in `studio-tui.ts`) reuse warmed KV cache prefixes without mutating session state.
- **Structured System Boundary & Tool-Result Freeze**: `system-prompt-wire.ts` defines `SYSTEM_PROMPT_BOUNDARY` (`<!-- hz:volatile-boundary -->`), and `content-replacement.ts` is wired into `loop.ts` (`MAX_SESSION_REPLACEMENT_STATES = 256`) so tool-result capping decisions freeze per tool-call ID.
- **In-Stream Read Prefetch & Server Framing**: `loop.ts` wires `rails.onToolCall` to a turn-scoped `StreamingToolExecutor` (via `buildSpeculationHost`) for guard-checked `pure | local_read` calls during SSE streaming; `daemon-server.ts` serializes per-session runs via `SessionRunCoordinator`, and `acp-server.ts` frames stdio via `cancel-safe-line-reader.ts`.
