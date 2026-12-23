---
title: How HorizonCode Works
description: The agent loop, Rust kernel guard, EffectHost, and receipt-backed execution model.
---

HorizonCode separates **reasoning** (the LLM loop in TypeScript/Bun) from **host authority** (the sandboxed Rust kernel guard).

## The execution loop

1. **Prompt assembly** — HorizonCode builds a cache-stable system prompt: static core instructions, followed by project instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, etc.), followed by the dynamic environment block (workspace, OS, shell, git status, kernel mode, and visible tools).
2. **Model turn & streaming** — Assistant tokens stream directly into the terminal Markdown renderer. Tool calls are parsed and repaired if minor schema issues occur.
3. **Guard admission** — Before any tool touches disk, spawns a shell, or invokes MCP, HorizonCode resolves a typed guard action (`fs.read`, `fs.write`, `shell.exec`, `mcp.invoke`) and evaluates it against the active permission mode, session leases, and Rust kernel hard-deny policies.
4. **EffectHost & receipts** — Host-mutating effects record structured receipts and preimage/postimage observations in the workspace state directory (`.hz/state/`), enabling later verification (`hzcode session verify`) and effect reconciliation (`/unknown`).
5. **Context management** — When conversations approach the model's context window, HorizonCode compacts older turns while preserving full transcripts in SQLite so `session_search` and `session_read` can retrieve exact earlier details on demand.

## Trusted vs. untrusted kernel mode

- **`kernel trusted` (when the Rust kernel binary passes SHA-256 pin verification):** Writes, `SessionStore` SQLite mutations, and execution route through the kernel guard with full hard-deny enforcement.
- **`kernel untrusted` (in-process fallback):** When the Rust kernel binary is absent, fails pin verification, or is unpinned under default `HZ_KERNEL_PIN=auto`, HorizonCode defaults to **read-only** safety posture unless you pin the binary (`HZ_KERNEL_SHA256` / `kernel/kernel.sha256`), pass `HZ_KERNEL_PIN=off` for explicit unpinned local dev, or pass `--allow-untrusted`.

## Runtime Performance & Cache Discipline
- **Structured prompt prefix**: `system-prompt-wire.ts` separates the cache-stable system prefix from the volatile tail via `SYSTEM_PROMPT_BOUNDARY`, and `content-replacement.ts` freezes tool-result capping decisions per tool-call ID so prompt prefixes stay warm across turns.
- **In-stream read prefetch**: During SSE streaming, `loop.ts` pre-enqueues guard-checked read-only tool calls (`onToolCall` -> `StreamingToolExecutor`) and reconciles them by SHA-256 fingerprint before post-stream dispatch.
- **Cache-sharing forked turns**: `forked-agent.ts` (`runForkedAgent`) and `memory/away-summary.ts` reuse the parent's `CacheSafeParams` with `skipCacheWrite: true` for zero-side-effect side tasks like `/away` recaps.
