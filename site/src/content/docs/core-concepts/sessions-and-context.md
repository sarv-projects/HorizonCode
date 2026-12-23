---
title: Sessions & Context
description: Workspace-scoped SQLite sessions, /sessions picker, --resume, and in-session lookback.
---

Every workspace maintains its own isolated session database (`.hz/state/hzcode.db`, with legacy `.hzcode/db.sqlite` fallback), indexed with SQLite full-text search (FTS) across both user prompts and assistant replies. When a trusted Rust kernel is active under EffectHost, session SQLite writes route through the kernel `sqlite.exec` OwnerLog primitive with preimage-digest pinning rather than ambient Bun SQLite writes.

## Resuming and switching sessions

```bash
# Resume the most recent session in this workspace
hzcode --continue
hzcode --resume

# Resume a specific session by full ID or unique prefix
hzcode --resume 6680235b
hzcode --session 6680235b

# Restore conversation history from a Markdown transcript
hzcode --restore [path]
```

Inside chat, use `/sessions`:

- `/sessions` — opens the interactive session picker (↑/↓ to browse, `Enter` to switch, `Ctrl+D` to delete a session cleanly from SQLite + FTS).
- `/sessions <id-prefix>` — switches directly to a matching session in the current workspace.
- `/sessions delete <id-prefix>` — deletes a session by ID or prefix.

## Searching past sessions & compacted turns

HorizonCode exposes two workspace-scoped tools to the model (and respects the current folder boundary so sessions from other repositories never leak):

- **`session_search`** — Full-text searches past sessions in the current workspace, or searches earlier turns of the **current** session (`currentSessionOnly: true`) after context compaction.
- **`session_read`** — Reads a bounded slice of messages (`offset` / `limit` / `maxChars`) from a specific session ID, keeping retrieved history safely within the active context window.
- **`ctx_inspect`** — Inspects current context window usage, compaction state, and available lookback history.
- **Session Durability & Hygiene** — Atomic session transfer (`session-transfer`) retries transient Windows AV/indexer file locks, `repeat-read-guard` prevents redundant file-read loops, `DateCwdReminderInjector` keeps temporal/CWD context accurate across long sessions, and `history-secret-filter` + `PIIVault` keep secrets out of persisted history.

## Session CLI utilities

```bash
# List sessions in the current workspace
hzcode session list

# Fork a session at a specific message index
hzcode session fork <id> --at 12

# Export a portable .hzs archive
hzcode session export <id> -o session.hzs

# Verify receipt chain and reconcile state (exits 3 on failure)
hzcode session verify <id>
```

## Resume Recaps & Strict Transcript Pairing
- **Away recaps (`/away` or `/recap`)**: `memory/away-summary.ts` uses the session's cached prefix (`runForkedAgent`, `skipCacheWrite: true`, tools disabled, default idle threshold 15 minutes) to generate a concise 2–3 line "where you left off" recap.
- **Strict tool-result pairing (`HZ_STRICT_TOOL_PAIRING=1`)**: For evals and training pipelines, `assertStrictToolResultPairing()` in `session.ts` fails fast if any assistant `tool_call` lacks a matching `tool_result` (also exposed via `eval-run.ts --strict-pairing`).
