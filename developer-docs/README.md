# HorizonCode Developer Specifications

These specifications document HorizonCode's cross-module architecture and runtime invariants that cannot be inferred from a single source file. They are not an API reference or an issue backlog.

## Authority

| Concern | Owner |
| --- | --- |
| Agent loop, tool contracts, providers, TUI, and session state | [`app/src/`](../app/src/) |
| Policy enforcement, EffectHost execution spine, sandboxing, and receipt ledger | [`kernel/src/`](../kernel/src/) |
| Shared protocol contracts & NDJSON wire types | [`app/src/contracts.ts`](../app/src/contracts.ts) |
| Contributor guardrails & local verification | [`AGENTS.md`](../AGENTS.md) |

## Subsystem Specifications

| Document | Scope |
| --- | --- |
| [Session Lifecycle](./session.md) | Prompt admission, workspace-scoped SQLite storage, compaction, and session-kernel reconciliation. |
| [Tool Registry & Execution](./tools.md) | Tool registration, pre-guard input repair, permission defect tunneling, and Code Mode isolation. |
| [Kernel & Guard G1](./kernel-and-guard.md) | Authority separation, EffectHost spine, R170/R172 barriers, egress policy, and receipt hashing. |
| [Providers & Catalog](./providers-and-catalog.md) | Model catalog resolution, provider-quirk shims, retry taxonomy, and `--mock` determinism. |
| [Surfaces & TUI](./surfaces-and-tui.md) | Scrollback-native TUI, headless `-p`, ACP server, PTY `shell_session`, and diagnostic gating. |

Do not add task checklists or temporary scratch notes here; keep specifications focused on durable system contracts.
