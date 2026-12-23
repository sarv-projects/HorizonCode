---
title: Git, Checkpoints & Undo
description: Safe read-only Git inspection, workspace undo, transcripts, and session replay in HorizonCode.
---

HorizonCode treats version control and edit reversibility as first-class safety rails.

## Read-Only Git Tools

The agent includes dedicated read-only Git tools so it can inspect repository history without running arbitrary shell commands:

- `git_status` — Working tree status, branch name, and untracked/modified files.
- `git_diff` — Staged or unstaged diffs, optionally scoped to specific paths.
- `git_log` — Recent commit history with hashes, authors, dates, and messages.
- `git_blame` — Line-by-line authorship for tracing when and why code changed.

HorizonCode **never** commits, amends, rebases, or pushes unless you explicitly ask it to.

## Undoing Agent Edits

Every file write or patch made by HorizonCode's editing tools (`edit`, `write`, `apply_patch`, `ast_edit`) records the prior file state so you can roll back cleanly:

- **In the TUI**: Run `/rewind [n]` to restore files from a checkpoint (in Studio TUI, `/rewind` opens `/timeline`; the `undo` tool is also available to the agent in `code` profile).
- **Via Tool**: The agent can invoke `undo` itself when a verification check fails and it wants to restore the original file before trying another approach.

## Transcripts & Session Replay

Every session produces two durable artifacts under `.hz/state/`:

1. **Structured Session Ledger (SQLite / JSONL)**: Records every turn, tool call, approval decision, and kernel receipt.
2. **Markdown Transcripts**: Human-readable `.md` logs saved to `.hz/state/transcripts/<session-id>.md` (disable with `HZ_MARKDOWN_TRANSCRIPT=0`).

You can resume an interrupted session or inspect past runs without losing context, and use the receipt ledger to audit exactly which files were touched and which commands ran.

## Opt-In Edit & Checkpoint Guards
- **Pre-edit & lint-fix checkpoints**: Set `HZ_GIT_DIRTY_COMMIT_BEFORE_EDIT=1` to snapshot a dirty working tree before agent edits, or `HZ_GIT_LINT_FIX_COMMIT=1` to commit automated lint fixes (both off by default).
- **Diff-entropy circuit breaker**: Set `HZ_EXPERIMENTAL_CIRCUITS=1` to activate `diffEntropyGuard` in `edit`, which refuses rewrites exceeding `40%` of a file unless `explicitRefactor: true` is supplied.
