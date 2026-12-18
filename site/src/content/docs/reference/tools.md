---
title: Built-In Tools Reference
description: Complete catalog of HorizonCode's read, edit, shell, git, planning, and web tools.
---

HorizonCode equips the agent with **46** statically registered, schema-validated tools grouped by capability and risk class (deferred tools are discovered on demand via `tool_search`).

## Codebase Exploration (Read-Only)

| Tool | Description |
| --- | --- |
| `read` | Read files with line numbers and anchors. |
| `grep` | Search file contents by regex or literal string. |
| `glob` | Match file paths using glob patterns. |
| `repo_map` | Generate a ranked structural map of top definitions per file. |
| `code_navigate` | Find symbol definitions and all references across the workspace. |
| `ast_search` | Structural AST pattern matching with metavariables. |
| `lint` / `lsp` | Retrieve language-server errors and diagnostics. |

## Editing & Deliverables (Mutating)

| Tool | Description |
| --- | --- |
| `edit` | Exact-match, all-occurrences, or anchored line-range file edits. |
| `write` | Create or overwrite files, creating parent directories as needed. |
| `apply_patch` | Apply multi-file unified or `*** Begin Patch` diffs. |
| `ast_edit` | AST-driven structural replacement across a file. |
| `undo` | Revert the agent's previous change to a file. |
| `present` | Declare intended final deliverable file paths. |

## Shell, Runtime & VCS

| Tool | Description |
| --- | --- |
| `shell` | Execute a one-shot shell command and return exit code + output. |
| `shell_bg` | Start, poll, tail, or kill long-running background processes, with declarative `wake_on` triggers (pattern or exit wakeups). |
| `shell_session` | Interactive PTY terminal session (`start`, `write`, `resize`, `close`). |
| `preview` | Session-scoped local dev-server lifecycle manager (deferred; activated via `tool_search`). |
| `debug` | Runtime inspection and diagnostics helper (deferred; activated via `tool_search`). |
| `git_status` | Read-only working tree status and branch info. |
| `git_diff` | Read-only staged or unstaged diffs. |
| `git_log` | Read-only commit history. |
| `git_blame` | Read-only line-by-line authorship. |
| `jj_status` / `jj_diff` / `jj_log` | Deferred read-only Jujutsu (`.jj`) workspace inspection tools (activated via `tool_search`). |

## Planning, Memory, Handoffs, Delegation & Web

| Tool | Description |
| --- | --- |
| `todo` / `todo_write` | Manage task checklists (`add`, `complete`, `drop`, `merge`, and structured batch writes; durable with `HZ_TODO_DURABLE=1`). |
| `ask_user` | Pause and prompt the user for a decision only they can make. |
| `agent` | Delegate scoped work to a child subagent profile (`never`, `explore`, `plan`, `code`, `review`). |
| `best_of_n` | Run parallel candidate attempts and select the best verified solution. |
| `tool_search` | Discover and activate deferred tools on demand without bloating the initial prompt. |
| `session_search` / `session_read` | Full-text search and bounded lookback across workspace sessions and compacted turns. |
| `history_snip_preview` | Preview compacted or snipped conversation history spans before expanding. |
| `ctx_inspect` | Inspect active context window usage, compaction state, and lookback availability. |
| `memory_search` / `memory_remember` / `memory_forget` | Search, store, and soft-delete workspace memory facts (with store-day decay and supersession). |
| `handoff_create` / `handoff_resume` / `handoff_search` | Create, resume, and search structured cross-session handoff packets. |
| `code_mode` / `code_mode_vm` | Execute isolated JavaScript/TypeScript in a Bun subprocess (`code_mode`) or VM sandbox (`code_mode_vm`) to chain tool calls and filter data. |
| `web_fetch` | Fetch an HTTPS URL with automatic HTML-to-Markdown conversion (or raw text/JSON) and DNS-pinned SSRF protection (rejects private/loopback IPs and binds the validated IP + TLS SNI directly to the connection). |
| `web_search` | Web search returning ranked titles, URLs, and snippets (fail-closed unless enabled). |
