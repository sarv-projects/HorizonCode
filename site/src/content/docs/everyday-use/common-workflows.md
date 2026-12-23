---
title: Common Workflows
description: Copy-paste playbooks for everyday coding tasks with HorizonCode — bug fixing, test generation, Unix-piped PR audits, AST refactors, worktrees, and agent migration.
---

Use these practical playbooks to get productive in HorizonCode immediately—whether you are debugging interactively in the Studio TUI or wiring read-only checks into CI.

## 1. Understand an unfamiliar codebase

Launch HorizonCode in any repository and ask it to combine PageRank repository mapping (`repo_map`) with symbol navigation (`code_navigate`):

```text
Map this repository, identify the main execution loop and storage layer, and list the top 5 files I should read first.
```

HorizonCode automatically folds read-only inspection calls in the TUI so you get a clean architectural map without raw grep noise.

## 2. Plan before touching files

For non-trivial changes, switch to `plan` mode so HorizonCode explores, proposes a concrete diff strategy, and waits for your approval before writing to disk:

```text
/mode plan
Add rate-limiting middleware to the authentication routes and explain which files and tests need to change.
```

Once the plan looks right, switch to `accept-edits` (or `default` for per-file approval cards), apply the changes, and inspect every hunk in the split-pane diff viewer:

```text
/mode accept-edits
Proceed with the plan and run the test suite to verify.
```

Use `/diff` at any time to review working-tree hunks side by side, or `/rewind [n]` to restore files from a checkpoint (in Studio TUI, `/rewind` opens `/timeline`).

## 3. Fix a failing test or stack trace

Paste the failing test command or pipe stderr directly into HorizonCode:

```bash
bun test 2>&1 | hzcode \
  --permission-mode plan \
  -p "Diagnose the root cause of this test failure and propose the minimal fix"
```

In interactive mode, ask HorizonCode to run the test inside its PTY `shell_session`, patch the bug, and re-run until green:

```text
Run `bun test src/auth/`, trace why token refresh fails on clock skew, fix the root cause, and add a regression test.
```

## 4. Unix-piped PR and security review

Pipe any git diff into headless `plan` mode for a fast, read-only audit with zero risk of unintended file edits:

```bash
git diff origin/main...HEAD | hzcode \
  --permission-mode plan \
  -p "Review this diff for logic regressions, missing edge-case tests, and security issues. Cite exact file and line numbers."
```

For machine-readable CI pipelines, add `--output-format json` or `--output-format stream-json`:

```bash
git diff origin/main...HEAD | hzcode \
  --permission-mode plan \
  --output-format json \
  -p "Return a JSON list of blocking issues in this diff"
```

## 5. Isolate risky refactors with Git worktrees

Run a large refactor or experimental spike on an isolated branch and directory without disturbing your main working tree:

```bash
hzcode --worktree refactor-storage-layer
```

HorizonCode creates and scopes the session to that worktree, keeping receipts, transcripts, and diffs completely separate from your active checkout.

## 6. Migrate rules, MCP servers, and skills from another agent

Already have project rules, MCP server definitions, or skills configured for Claude Code, Codex, or OpenCode? Run `/import` inside the TUI:

```text
/import
```

HorizonCode discovers existing configs and idempotently migrates them into `.hz/` without overwriting your custom HorizonCode overrides.

## 7. Rewind, fork, or share a session

- **Jump, fork, or recap mid-conversation:** Run `/timeline` to inspect earlier turns, rewind the view, or fork a fresh branch of exploration, or run `/away` (`/recap`) to summarize where you left off after a break.
- **Search long sessions:** Run `/find <query>` to fuzzy-search messages and jump directly to the matching turn.
- **Verify and share:** Audit cryptographic receipts and export a self-contained offline HTML replay for teammates:

```bash
hzcode session verify <session-id>
hzcode share <session-id>
```
