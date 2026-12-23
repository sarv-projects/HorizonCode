# AGENTS.md — Contributor & Coding Agent Guide

HorizonCode (`hzcode`) splits reasoning (TypeScript on Bun `1.3+` in `app/`) from enforcement (a SHA-256-pinned Rust security kernel in `kernel/`). Licensed under **Apache-2.0** ([`LICENSE`](LICENSE) + [`NOTICE`](NOTICE)).

## Authoritative Sources

When prose disagrees with behavior, trust **code + tests** first and update the matching spec in the same change.

| Area | Source of Truth |
| --- | --- |
| Agent loop, tools, providers, TUI, sessions | [`app/src/`](app/src/) |
| Rust security kernel, EffectHost, sandboxing, receipts | [`kernel/src/`](kernel/src/) |
| Frozen NDJSON wire & protocol types (additive-only) | [`app/src/contracts.ts`](app/src/contracts.ts) |
| Subsystem architecture specs | [`developer-docs/README.md`](developer-docs/README.md) |
| CI & verification gate catalogue | [`ops/README.md`](ops/README.md) · [`ops/gate-catalogue.md`](ops/gate-catalogue.md) |
| End-user documentation site (Astro/Starlight) | [`site/src/content/docs/`](site/src/content/docs/) |

## Subsystem Specifications (`developer-docs/`)

- [`developer-docs/session.md`](developer-docs/session.md) — Prompt admission, SQLite session storage, compaction, and session-kernel reconciliation.
- [`developer-docs/tools.md`](developer-docs/tools.md) — Tool registration, pre-guard input repair, permission defect tunneling, and Code Mode isolation.
- [`developer-docs/kernel-and-guard.md`](developer-docs/kernel-and-guard.md) — Authority separation, EffectHost spine, R170/R172 barriers, egress policy, and receipt hashing.
- [`developer-docs/providers-and-catalog.md`](developer-docs/providers-and-catalog.md) — Model catalog resolution, provider shims, retry taxonomy, and deterministic mock testing.
- [`developer-docs/surfaces-and-tui.md`](developer-docs/surfaces-and-tui.md) — Studio & scrollback TUI, headless `-p`, ACP server, PTY `shell_session`, and diagnostics.

## Core Invariants & Guardrails

- **Protocol stability:** [`app/src/contracts.ts`](app/src/contracts.ts) wire types are additive-only; keep TS and Rust (`kernel/src/protocol.rs`) RPC methods in parity (`app/tests/ops/contract-drift.test.ts`).
- **Kernel binary pin:** When modifying `kernel/`, rebuild the release binary and refresh the SHA-256 pin (`kernel/kernel.sha256` / `kernel/kernel.sha256.win32`) before running kernel-backed tests.
- **Security honesty:** Never claim shell-net egress is `enforced`. Keep `SECURITY.md` and user docs aligned with actual runtime enforcement.
- **Zero runtime npm dependencies in `app/`:** Keep `app/` dependency-free at runtime on Bun `1.3+`.

## Build, Test & Verification

```bash
# Typecheck and unit/integration tests (TypeScript)
bun run typecheck
bun run test

# Build and test the Rust security kernel
bun run build:kernel
bun run test:kernel

# Build docs website
bun run site:build

# Run full verification gates (Linux / WSL)
bash ops/gates.sh
```

Before finishing a change, run `bun run typecheck`, targeted `bun test` suites (and `bun run test:kernel` for Rust changes), and update any affected `developer-docs/` or `site/src/content/docs/` pages in the same commit.
