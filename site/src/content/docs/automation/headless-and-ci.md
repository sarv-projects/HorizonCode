---
title: Headless Mode & CI Automation
description: Run HorizonCode non-interactively in scripts, pre-commit checks, and CI pipelines.
---

HorizonCode can run completely headlessly without launching the interactive TUI, making it suitable for CI checks, automated code reviews, batch refactors, and scripted audits.

## One-Shot Headless Runs

Pass `-p` (or `--print`) with a prompt to execute a single task and exit when complete:

```bash
hzcode -p "Audit app/src/ for unhandled promise rejections and summarize findings"
```

You can also pipe input via stdin:

```bash
git diff origin/main...HEAD | hzcode -p "Review this diff for security issues"
```

## Useful Flags for Automation

| Flag | Purpose |
| --- | --- |
| `-p, --print [text]` | Run non-interactively and print the final response to stdout (reads from stdin when `[text]` is omitted). |
| `--permission-mode <mode>` | Set permission mode (`plan` or `read-only` for CI audits, `accept-edits` for automated fixes). |
| `--output-format <fmt>` | Output format with `-p`: `text` (default), `json`, or `stream-json`. |
| `--mock` | Use the deterministic mock provider for smoke-testing pipelines without API spend — gated behind `HZ_ALLOW_MOCK_PROVIDER=1` (for example `HZ_ALLOW_MOCK_PROVIDER=1 hzcode --mock`) for offline demos/tests. |
| `--show-prompts` | Print the assembled system prompt and exit (useful for verifying instruction files and skills). |
| `--workspace <path>` | Target a specific workspace directory. |

## Recommended CI Pattern: Read-Only Audit

In GitHub Actions or local hooks, start with `--permission-mode plan` (or `read-only`) so the agent can read files, run `grep`/`ast_search`/`git_diff`, and produce a report without mutating the repository:

```bash
hzcode \
  --permission-mode plan \
  -p "Check the uncommitted diff for regressions, missing tests, or policy violations."
```

When you want automated fixes in an isolated branch or container, switch to `--permission-mode accept-edits` and run your test suite afterward to verify the patch before committing.

## Budgets, Verification & Eval / Batch Runners
- **Run budgets**: Bound headless runs with `--max-steps <n>`, `--max-tokens <n>`, and `--max-wall-ms <n>`.
- **Command scripts & verification**: Use `hzcode run <prompt>` (executes `.hz/commands`), `hzcode h2h [--live] [--tasks N]` (head-to-head harness), and `hzcode verify-artifact --goal <text> [--plan ...] [--diff ...] [--test ...] [--browser-url <url>]`.
- **Eval runner (`app/src/eval-run.ts`)**: Supports `--cases <file.json>`, `--postmortems <dir>`, `--bench-corpus <file.jsonl>`, `--forbidden <text|file>`, `--strict-pairing` (enforces `assertStrictToolResultPairing`), `--metrics-out`, `--max-suite-wall-ms`, `--max-suite-cost-usd`, `--ratchet`, `--keep`, and `--live`.
- **Batch runner (`app/src/batch-run.ts`)**: Resumable JSONL batch executor supporting `--job <file.jsonl>`, `--filter`, `--arm`, `--shuffle [seed]`, `--slice start:end`, `--resume`, `--dry-run`, `--status`, `--live`, and `--concurrency N`.
