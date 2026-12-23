---
title: EffectHost Kernel & Receipts
description: Fail-closed Rust kernel spine, cryptographic approval gates, SQLite mutator barriers, egress policy, and receipt reconciliation.
---

HorizonCode separates **agent reasoning** (TypeScript / Bun) from **effect enforcement** (the trusted Rust EffectHost kernel). When enabled, side effects cannot silently bypass policy or run without leaving an auditable receipt.

## Fail-Closed Kernel Spine

When a trusted Rust kernel binary is present, HorizonCode defaults to fail-closed enforcement:

| Environment Variable | Default (Kernel Present) | Role |
| --- | --- | --- |
| `HZ_KERNEL_PIN` | `auto` | Verifies the kernel binary SHA-256 against `HZ_KERNEL_SHA256` or `kernel/kernel.sha256` (`.win32` on Windows). Unpinned `auto` runs refuse `trusted` mode and stay `untrusted` (`require` fails hard; `off` opts into unpinned local dev). |
| `HZ_EFFECT_HOST_KERNEL` | `require` | Enforces routing through the trusted Rust EffectHost kernel spine. |
| `HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK` | `1` | Refuses unrouted ambient Bun fallback when EffectHost is active. |
| `HZ_EFFECT_HOST_KERNEL_EXTENDED` | `1` | Routes `hooks.json` and MCP tool calls through the kernel OwnerLog. |
| `HZ_EFFECT_HOST_EDIT_REPAIR` | `1` | Routes edit repair rungs through unique kernel paths. |
| `HZ_CODEMODE_EFFECT_HOST` | `1` | Admits `code_mode` execution through the EffectHost boundary. |
| `HZ_GUARD_G1_WIRE` | `1` | Enables Guard G1 protocol V2 primary-field projection (`0` for legacy). |

## Approval Identity, SQLite OwnerLog & Sandbox Integrity

- **Kernel-Owned Session SQLite (`sqlite.exec` OwnerLog)**: When a trusted kernel is active under EffectHost, `SessionStore` SQLite writes (`hzcode.db`) route through the kernel `sqlite.exec` primitive with preimage-digest pinning and file-locked chunked batches rather than ambient Bun SQLite writes.
- **SQLite Mutator Latch (`HZ_R170_SQLITE_BARRIER=1`)**: Guards mutating state transitions under EffectHost.
- **Keyed Issuer Stamps (`HZ_R172_REQUIRE_KEYED=1`)**: Requires keyed v2 issuer stamps on guarded receipts (with race-safe concurrent issuer key initialization).
- **Human Principal Gates (`HZ_HUMAN_PRINCIPAL_STRICT=1`, `HZ_HUMAN_CRYPTO_PRINCIPAL=1`)**: Ties interactive user approvals to a verified local human principal signature (`humanSig`) on the approval path.
- **Cross-Platform Sandbox Helper Canary & Digest Pinning**: `hz-sandbox-exec` (Linux) and `hz-sandbox-exec.exe` (Windows) run a live startup canary check that captures their SHA-256 digest; HorizonCode re-verifies that exact digest immediately before every sandboxed spawn to prevent post-canary binary substitution.
- **Windows DOS-Device & ADS Confinement**: `kernel/src/sandbox_path_verify.rs` blocks Windows reserved DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, including extension and NTFS Alternate Data Stream forms) during workspace path verification.
- **Rust Supply-Chain & Lint Guardrails**: `kernel/deps-allow.txt`, `kernel/deny.toml`, `kernel/clippy.toml` (`disallowed-methods` for `std::env::set_var`/`remove_var`), and `ops/check-rust-guardrails.mjs` enforce crate allowlisting, DAG checks, and compile-time safety gates on `hz-kernel`.
- **Durable Session Inbox & Content-Addressed Instruction Deltas**: `SessionInboxStore` (`app/src/core/session-inbox.ts`) tracks durable steer-vs-queue prompts and orphan-fails interrupted streaming tool calls on crash recovery, while `InstructionBlobStore` (`app/src/core/instruction-blob.ts`) SHA-256 hashes assembled instructions and emits `hz.session.instructions.updated` value deltas.

## Session-Scoped Receipt Reconciliation & Ledger Integrity

Every guarded tool call produces a receipt in the kernel ledger. Event-stream names use injective percent-encoding so distinct streams never collide on disk, and chain verification fails closed on unreadable or inaccessible evidence (only `NotFound` maps to an empty chain). At turn boundaries, HorizonCode reconciles the current session's tool calls against kernel receipts (scoped strictly to the active session so receipts from prior sessions do not false-latch a new session).

- If an unpaired mutating receipt or open `UNKNOWN` effect is detected, `HZ_EFFECT_RECONCILE_BLOCK=resource` latches mutating tools and displays `BLOCK resource` in the status bar.
- Inspect and clear a clean latch with `/unknown reconcile` or `/unknown reconcile --probe` (or `/unknown release` after manual review).

## Shell Egress Policy

Shell commands are evaluated against the workspace egress policy in **`egress:advisory`** mode (auditing and surfacing network-touching commands). Note that HorizonCode does not currently enforce shell-level network egress via a routed MITM proxy — shell-net egress is reported honestly as advisory, never `enforced`.

## Additional Defense-in-Depth Controls
- **Canonical path containment (`path-containment.ts`)**: Shared Windows/POSIX containment and case-normalization checks across daemon, session, write, patch, journal, and undo paths.
- **Bounded shell AST scanner (`shell-scan.ts`)**: Enforces 64 KiB length, depth 32, 50 ms timeout, and 50,000-node DoS caps (failing closed via `opaque: true`).
- **Workspace hook trust gate (`hooks.ts`)**: Workspace `hooks.json` files are ignored until explicitly trusted via `trustedWorkspaceHooks`.
- **Signed managed policy (`managed_policy.rs`)**: `hzManagedPolicy` verifies an Ed25519-signed envelope around `policy.json` against `HZ_MANAGED_POLICY_PUBKEYS`.
- **Strict transcript pairing (`HZ_STRICT_TOOL_PAIRING=1`)**: Fails fast on any unpaired `tool_call` / `tool_result` in evals and training runs.
