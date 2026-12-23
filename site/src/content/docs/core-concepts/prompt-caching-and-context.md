---
title: Prompt Caching & Context
description: How HorizonCode keeps prompt caches hot, prevents context rot, spills oversized tool outputs safely, and compacts long sessions.
---

Long coding sessions fail in two common ways: **prompt cache thrashing** (which spikes latency and token cost) and **context rot** (where noisy build logs push actual code out of the model's attention window). HorizonCode addresses both structurally inside the runtime.

## Why prompt cache stability matters

Modern LLM providers cache the static prefix of your conversation (system instructions, tool schemas, and earlier turns). If an agent mutates its system prompt mid-session—for example, by injecting timestamps, dynamic file trees, or newly loaded instructions directly into the system block—it invalidates the entire cached prefix on every turn.

### `InstructionBlobStore` SHA-256 delta updates

Instead of rewriting the static system prompt when project instructions (`AGENTS.md`, `.hz/` rules, or skill prompts) change mid-session, HorizonCode hashes instruction blobs with SHA-256 via `InstructionBlobStore`:

1. The static system prompt prefix remains byte-identical across turns so provider prompt caches stay warm.
2. When an instruction file changes on disk, HorizonCode emits a compact `hz.session.instructions.updated` delta event rather than mutating the top-level prefix.
3. Only the changed instruction delta is appended to the live turn stream, preserving cache hits for all prior conversation turns.

## Bounded head + tail tool spilling

Verbose test runs, build logs, or large file reads can easily dump 100 KB+ into a single tool result. HorizonCode's 3-channel tool architecture (`Tool.make`) separates what the model sees from what the user and runtime see:

- **`llm` channel (bounded):** Oversized outputs are automatically truncated with a **head + tail** window so both the command header and the final failure summary stay visible to the model, while the full output is spooled to disk with a pointer for targeted inspection.
- **`ui` channel (clean):** The terminal UI renders concise summaries and folds consecutive read-only calls so your scrollback stays readable.
- **`data` channel (structured):** Typed metadata flows directly to the runtime, receipts, and `code_mode_vm` scripts without forcing the LLM to parse raw terminal text.

## Compaction and context budgeting

The TUI status bar displays a live context gauge (`◑ 4% · 12k/262k`) tracking active token usage against the selected model's context window.

- **Branching or resetting at milestones:** Use `/fork` or `/new` at natural phase boundaries (for example, after finishing a research phase and before starting implementation) to keep context lean while preserving prior sessions.
- **Automatic safeguards:** When a session approaches context capacity, HorizonCode compacts older tool outputs and low-signal turns before the provider rejects the request.
- **Fresh turns with `/clear` or `/timeline`:** Use `/clear` when pivoting to an unrelated task, or `/timeline` to fork back to an earlier turn before a dead-end debugging tangent polluted the context.

## Best practices for fast, low-cost sessions

| Habit | Why it helps |
| --- | --- |
| Use `@file` mentions instead of asking the agent to grep broadly | Pins exact files into context in one step and avoids multi-turn search noise |
| Fork or start fresh at phase boundaries (`/fork` or `/new` after planning) | Clears exploratory tool outputs while preserving prior session history |
| Use `/mode plan` for initial scoping | Prevents speculative edits and rollback noise from filling the transcript |
| Offload multi-file batch reads to subagents or Code Mode | Keeps intermediate inspection loops out of the main conversation window |
| Start a fresh session or `--worktree` per task | Avoids dragging stale diffs and unrelated symbol graphs across features |

## Anthropic Cache Breakpoints, 1h TTL & Warm Cache Edits
- **Cache breakpoints (ON by default)**: `applyAnthropicRequestCacheBreakpoints` stamps up to 4 ephemeral breakpoints across system and stable message prefixes (`HZ_ANTHROPIC_CACHE_BREAKPOINTS=0` disables).
- **1-hour TTL & sticky latches**: Set `HZ_ANTHROPIC_CACHE_1H=1` to stamp `ttl: "1h"` and latch the `extended-cache-ttl-2025-04-11` beta header via per-session `PromptCacheLatches`.
- **Warm-cache MicroCompact**: Set `HZ_ANTHROPIC_WARM_CACHE_EDITS=1` to emit non-mutating `context_management.edits` (`context-management-2025-06-27` beta, with automatic `rejectedAnthropicBetas` fallback).
- **In-history system updates & forensics**: Set `HZ_SYSTEM_PROMPT_IN_HISTORY=1` to keep the base system prompt byte-stable while delivering volatile updates as trailing `[harness-system-update]` blocks; `PromptCacheForensics` monitors 12 cache-break signals across turns.
- **Cache-sharing forked turns**: `runForkedAgent` (`forked-agent.ts`) reuses the parent's exact `CacheSafeParams` with `skipCacheWrite: true` so side recaps (`/away`) hit the warmed prefix without busting it.
