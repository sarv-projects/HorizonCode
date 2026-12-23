---
title: Built-In Tools Reference
description: Complete catalog of HorizonCode's 46 statically registered tools (45 model-visible plus the hidden `todo_write` alias), kernel risk classes, output limits, and example prompts.
---

HorizonCode equips the agent with **46** statically registered, schema-validated tools (45 model-visible plus the hidden `todo_write` compatibility alias) grouped by capability and kernel risk class. Deferred tools remain hidden from the initial system prompt to save tokens and are activated on demand via `tool_search`.

## Output limits & safety defaults

- **Bounded tool output:** Large file reads, grep results, and shell streams are automatically truncated to safe context budgets (with line/byte ranges returned so the agent can page precisely without blowing up token usage).
- **Workspace containment:** Every filesystem and VCS tool resolves symlinks and enforces workspace-root confinement in `hz-kernel`.
- **Plan-mode staging:** In `/mode plan`, mutating tools (`edit`, `write`, `apply_patch`, `ast_edit`) stage diffs for review via `/changes` and `/apply` instead of writing directly to disk.

## Codebase Exploration (Read-Only)

| Tool | Kernel class | Description |
| --- | --- | --- |
| `read` | `fs.read` | Read files with line numbers, bounded offsets, and content anchors. |
| `grep` | `fs.read` | Search file contents by regex or literal string across the workspace. |
| `glob` | `fs.read` | Match file paths using glob patterns while respecting `.gitignore`. |
| `repo_map` | `fs.read` | Generate a ranked structural map of top definitions per file. |
| `code_navigate` | `fs.read` | Find symbol definitions and all references across the workspace. |
| `ast_search` | `fs.read` | Structural AST pattern matching with metavariables. |
| `lint` / `lsp` | `fs.read` | Retrieve language-server errors, warnings, and diagnostics. |

**Example prompts:**
```text
Map the repository with repo_map and list the top entry points for the CLI and kernel.
```
```text
Use ast_search to find every call to fs.writeFileSync in app/src that does not specify utf8 encoding.
```

## Editing & Deliverables (Mutating)

| Tool | Kernel class | Description |
| --- | --- | --- |
| `edit` | `fs.write` | Exact-match, all-occurrences, or anchored line-range file edits. |
| `write` | `fs.write` | Create or overwrite files, creating parent directories as needed. |
| `apply_patch` | `fs.write` | Apply multi-file unified or `*** Begin Patch` diffs atomically. |
| `ast_edit` | `fs.write` | AST-driven structural replacement across a file. |
| `undo` | `fs.write` | Revert the agent's previous change to a file. |
| `present` | `session.meta` | Declare intended final deliverable file paths. |

**Example prompt:**
```text
Refactor parseConfig in src/config.ts using edit, then show the diff before touching any test files.
```

## Shell, Runtime & VCS

| Tool | Kernel class | Description |
| --- | --- | --- |
| `shell` | `shell.exec` | Execute a one-shot shell command and return exit code, stdout, and stderr. |
| `shell_bg` | `shell.exec` | Start, poll, tail, or kill long-running background processes with declarative `wake_on` triggers. |
| `shell_session` | `shell.exec` | Interactive PTY terminal session (`start`, `write`, `resize`, `reattach` with `afterOffset`, `close`). |
| `preview` | `shell.exec` | Session-scoped local dev-server lifecycle manager (deferred; activated via `tool_search`). |
| `debug` | `shell.exec` | Runtime inspection and diagnostics helper (deferred; activated via `tool_search`). |
| `git_status` | `vcs.read` | Read-only working tree status and branch info. |
| `git_diff` | `vcs.read` | Read-only staged or unstaged diffs. |
| `git_log` | `vcs.read` | Read-only commit history. |
| `git_blame` | `vcs.read` | Read-only line-by-line authorship. |
| `jj_status` / `jj_diff` / `jj_log` | `vcs.read` | Deferred read-only Jujutsu (`.jj`) workspace inspection tools (activated via `tool_search`). |

**Example prompt:**
```text
Start the Astro dev server in shell_bg, wait until it prints Local, then verify the homepage returns HTTP 200.
```

## Planning, Memory, Handoffs, Delegation & Web

| Tool | Kernel class | Description |
| --- | --- | --- |
| `todo` (`todo_write` hidden alias) | `session.state` | Manage task checklists (`add`, `complete`, `drop`, `merge`, and structured batch writes; durable with `HZ_TODO_DURABLE=1`). |
| `ask_user` | `session.ui` | Pause and prompt the user for a decision only they can make. |
| `agent` | `agent.spawn` | Delegate scoped work to a child subagent profile (`never`, `explore`, `plan`, `code`, `review`). |
| `best_of_n` | `agent.spawn` | Run parallel candidate attempts and select the best verified solution. |
| `tool_search` | `session.meta` | Discover and activate deferred tools on demand using field-weighted scoring and `maxResults` (`1–50`). |
| `session_search` / `session_read` | `session.read` | Full-text search and bounded lookback across workspace sessions and compacted turns. |
| `history_snip_preview` | `session.read` | Preview compacted or snipped conversation history spans before expanding. |
| `ctx_inspect` | `session.read` | Inspect active context window usage, compaction state, and lookback availability. |
| `memory_search` / `memory_remember` / `memory_forget` | `memory.rw` | Search, store, and soft-delete workspace memory facts (with store-day decay and supersession). |
| `handoff_create` / `handoff_resume` / `handoff_search` | `session.state` | Create, resume, and search structured cross-session handoff packets. |
| `code_mode` / `code_mode_vm` | `sandbox.eval` | Execute isolated JavaScript/TypeScript in a Bun subprocess (`code_mode`) or VM sandbox (`code_mode_vm`) to chain tool calls and filter data. |
| `web_fetch` | `net.fetch` | Fetch an HTTPS URL with automatic HTML-to-Markdown conversion (or raw text/JSON) and DNS-pinned SSRF protection. |
| `web_search` | `net.search` | Web search returning ranked titles, URLs, and snippets (fail-closed unless enabled). |

**Example prompt:**
```text
Run ctx_inspect to check our token budget, then create a handoff packet with handoff_create summarizing what remains for the next session.
```

> **Edit circuit breaker:** When `HZ_EXPERIMENTAL_CIRCUITS=1` is set, `edit` activates `diffEntropyGuard` and refuses rewrites exceeding `40%` of a file unless `explicitRefactor: true` is passed.
