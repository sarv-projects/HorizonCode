# Session Lifecycle

## Workspace Scoping

- Sessions are stored per workspace under `<workspace>/.hz/state/` in SQLite and optional Markdown transcripts (`.hz/state/transcripts/<session-id>.md`, disabled via `HZ_MARKDOWN_TRANSCRIPT=0`).
- `/sessions` and `--resume` read from the active workspace store so sessions from one repository never leak into another.

## Turn Coordination & Compaction

- **Per-session run coordination** (`app/src/core/session-run-coordinator.ts`) serializes concurrent turn requests on the same session.
- **Compaction** (`app/src/core/compaction-*.ts`) preserves recent turns, tool outputs, and active `todo` state while summarizing older context when approaching model limits.
- **Session-scoped kernel reconciliation** (`app/src/core/session-kernel-reconcile.ts`, `effect-reconcile-probe.ts`): At turn boundaries, receipts are filtered strictly to the active session ID. Unpaired mutating receipts latch `HZ_EFFECT_RECONCILE_BLOCK=resource` until cleared via `/unknown reconcile`.
