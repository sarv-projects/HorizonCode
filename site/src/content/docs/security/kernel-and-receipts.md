---
title: EffectHost Kernel & Receipts
description: Fail-closed Rust kernel spine, cryptographic approval gates, SQLite mutator barriers, egress policy, and receipt reconciliation.
---

HorizonCode separates **agent reasoning** (TypeScript / Bun) from **effect enforcement** (the trusted Rust EffectHost kernel). When enabled, side effects cannot silently bypass policy or run without leaving an auditable receipt.

## Fail-Closed Kernel Spine

When a trusted Rust kernel binary is present, HorizonCode defaults to fail-closed enforcement:

| Environment Variable | Default (Kernel Present) | Role |
| --- | --- | --- |
| `HZ_EFFECT_HOST_KERNEL` | `require` | Enforces routing through the trusted Rust EffectHost kernel spine. |
| `HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK` | `1` | Refuses unrouted ambient Bun fallback when EffectHost is active. |
| `HZ_EFFECT_HOST_KERNEL_EXTENDED` | `1` | Routes `hooks.json` and MCP tool calls through the kernel OwnerLog. |
| `HZ_EFFECT_HOST_EDIT_REPAIR` | `1` | Routes edit repair rungs through unique kernel paths. |
| `HZ_CODEMODE_EFFECT_HOST` | `1` | Admits `code_mode` execution through the EffectHost boundary. |
| `HZ_GUARD_G1_WIRE` | `1` | Enables Guard G1 protocol V2 primary-field projection (`0` for legacy). |

## Approval Identity & Mutator Barriers

- **SQLite Mutator Latch (`HZ_R170_SQLITE_BARRIER=1`)**: Guards mutating state transitions under EffectHost.
- **Keyed Issuer Stamps (`HZ_R172_REQUIRE_KEYED=1`)**: Requires keyed v2 issuer stamps on guarded receipts.
- **Human Principal Gates (`HZ_HUMAN_PRINCIPAL_STRICT=1`, `HZ_HUMAN_CRYPTO_PRINCIPAL=1`)**: Ties interactive user approvals to a verified local human principal signature (`humanSig`) on the approval path.

## Session-Scoped Receipt Reconciliation

Every guarded tool call produces a receipt in the kernel ledger. At turn boundaries, HorizonCode reconciles the current session's tool calls against kernel receipts (scoped strictly to the active session so receipts from prior sessions do not false-latch a new session).

- If an unpaired mutating receipt or open `UNKNOWN` effect is detected, `HZ_EFFECT_RECONCILE_BLOCK=resource` latches mutating tools and displays `BLOCK resource` in the status bar.
- Inspect and clear a clean latch with `/unknown reconcile` or `/unknown reconcile --probe` (or `/unknown release` after manual review).

## Shell Egress Policy

Shell commands are evaluated against the workspace egress policy (`egress:advisory` by default, or strict enforcement when configured), keeping network-touching shell commands visible and auditable.
