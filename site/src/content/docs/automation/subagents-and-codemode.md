---
title: Subagents & Code Mode
description: Delegate scoped work to specialized subagent profiles and chain tool calls programmatically with Code Mode.
---

Complex tasks often overflow a single conversation context or require dozens of sequential tool calls. HorizonCode solves both with **Subagents** and **Code Mode**.

## Subagent Delegation

The main agent can delegate focused tasks to child subagents, each running with an isolated context window and a least-privilege tool profile:

| Profile | Capabilities | Best For |
| --- | --- | --- |
| `never` | `grep` and `glob` only | Fast file/pattern discovery with zero side effects. |
| `explore` | Read-only codebase search, AST search, and file reading | Mapping unfamiliar modules or tracing call graphs. |
| `plan` | Read-only analysis + architectural planning | Designing multi-file changes before editing. |
| `code` | Full workspace edit and verification tools | Implementing an isolated feature or bugfix. |
| `review` | Read-only diff, git, and diagnostic inspection | Independent security or correctness review of a patch. |

Subagents return a concise summary to the parent loop, keeping the main context window clean and focused.

## Code Mode (`code_mode`)

Instead of spending 10–15 LLM round-trips to read files, filter results, and compute summaries, HorizonCode can execute short JavaScript programs inside an isolated Bun subprocess via `code_mode`.

- **Tool Chaining**: A single `code_mode` call can invoke multiple read/search tools, filter or aggregate the JSON output in JavaScript, and return only the distilled result.
- **EffectHost Gating**: Under EffectHost (`HZ_CODEMODE_EFFECT_HOST=1`, enabled by default when the trusted kernel is active), `code_mode` calls are admitted through the kernel boundary rather than executing as ambient Bun processes.
- **Token Savings**: Large intermediate tool outputs stay inside the subprocess instead of consuming prompt tokens.

## Cache-Sharing Forked Agents
Alongside isolated `subagent.ts` child sessions, `app/src/core/forked-agent.ts` (`runForkedAgent`, `captureCacheSafeParams`) runs single-turn side tasks that reuse the parent session's exact `system`, `tools`, `model`, and `messagesPrefix` with `skipCacheWrite: true` and `canUseTool` gating (used by `memory/away-summary.ts` for `/away` recaps).
