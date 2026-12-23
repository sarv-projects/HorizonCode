# Verification Gate Catalogue (`ops/gate-catalogue.md`)

Companion to [`ops/gates.sh`](gates.sh), the fail-fast local and CI verification runner.

**Two states only:**
- **`runnable`** — executed by `bash ops/gates.sh` under a named step.
- **`declared-gap`** — planned quality gate with no automated enforcement surface yet. A gate is never marked `runnable` because an adjacent test passes.

## 1. Runnable Gates (`ops/gates.sh`)

All nine steps run fail-fast (`bash ops/gates.sh`) with per-step temp logs. End-to-end steps pin the provider to `mock` under a throwaway `HOME`, so the runner never makes network calls or spends API credits.

| Step | What it verifies |
| --- | --- |
| `rust-kernel-suite` | `cargo test --locked` in `kernel/` passes all Rust kernel unit and integration tests. |
| `kernel-selftest` | `hz-kernel --selftest --state-dir <fresh tmpdir>` exits `0` with `SELFTEST OK` (builds release binary first if absent). |
| `ts-typecheck` | `bun run typecheck` (`tsc --noEmit`) in `app/` exits `0` with zero type errors (runs `bun install` for dev type definitions on a clean checkout). |
| `ts-suite` | `bun test` in `app/` passes the TypeScript unit, tool, provider, TUI, and ops test suites (root-incompatible permission tests skip via behavioral probe). |
| `e2e-headless-smoke` | Fresh workspace `printf 'list files' \| ./bin/hzcode --workspace <tmp>` exits `0`, prints the mock tool exchange, and writes a non-empty `receipts.jsonl`. |
| `e2e-budget-rail` | Same headless run with `HZ_MAX_STEPS=1` exits `5` with the step-budget notice. |
| `e2e-usage-error` | `./bin/hzcode --max-steps nope` exits `2` with a diagnostic naming the invalid flag. |
| `startup-latency` | Median of 5 timed runs (after 1 warm-up) stays within `500 ms` for `hzcode --version` and `1000 ms` for a headless mock turn (exit `0` required; override via `HZ_LATENCY_VERSION_MS` / `HZ_LATENCY_TURN_MS`). |
| `ruling-ceiling` | Runs `app/tests/ops/doc-ruling-consistency.test.ts` (automatically skips on public clones without local internal docs). |

## 2. Planned / Declared-Gap Gates

These design-target gates are tracked here for transparency and are **not** enforced by `ops/gates.sh` yet:

| Gate | State | Why it is not runnable yet |
| --- | --- | --- |
| `gate:parity-ratchet` | `declared-gap` | No machine-readable `CapabilityRecordV1` matrix exists in the tree to round-trip or ratchet. |
| `gate:cache-guard` | `declared-gap` | System prompts are assembled per run (`app/src/core/loop.ts`) without a golden compiled-prefix hash directory. |
| `gate:layering` | `declared-gap` | Single TypeScript package (`app/`) and Rust kernel crate (`kernel/`); no formal module-rank import checker is wired. |
| `gate:frontend-parity` | `declared-gap` | No automated per-surface capability-edge inventory across Studio TUI, scrollback TUI, headless, and ACP surfaces. |
| `gate:file-size` | `declared-gap` | No frozen file-size baseline or automated size ratchet script. |
| `gate:function-size` | `declared-gap` | No frozen function-size baseline or automated AST size checker. |
| `gate:wire-parity` | `declared-gap` | `app/src/contracts.ts` and `kernel/src/protocol.rs` are checked by `app/tests/ops/contract-drift.test.ts`, not a code-generating single owner. |
| `gate:sensitive-path-coverage` | `declared-gap` | No manifest-level `sensitive:` path set exists to prove exhaustive policy coverage against. |
| `gate:boundary-test` | `declared-gap` | Subagent delegation (`app/src/core/subagent.ts`) has no static caller allowlist enforced in CI. |
| `gate:tool-declaration` | `declared-gap` | `Tool` (`app/src/contracts.ts`) validates name, description, schema, and `concurrencyClass`, not separate capability/idempotency metadata. |
| `gate:receipt-coverage` | `declared-gap` | Tool calls are receipted centrally by the loop, without per-tool declared observation paths to check. |
| `gate:no-unknown-retry` | `declared-gap` | No automated CI check yet proves `UNKNOWN` settlement states cannot be silently retried across all effect paths. |
| `gate:kernel-pin` | `declared-gap` | Runtime verifies `kernel.sha256` / `kernel.sha256.win32` via `verifyKernelPin`, but no signed release-manifest CI gate exists yet. |
| `gate:cross-plane-abi` | `declared-gap` | Cross-plane transport is NDJSON over stdio rather than a versioned FFI ABI; refusal finality is covered by unit/integration tests instead. |
| `gate:doc-status` | `declared-gap` | Status tables are maintained manually rather than generated from executable CI evidence commands. |
| `gate:dead-lane-fail-closed` | `declared-gap` | No feature-flagged optional lane matrix exists to test disabled-lane refusal systematically. |
| `gate:provenance` | `declared-gap` | Root [`LICENSE`](../LICENSE) (`Apache-2.0`) and [`NOTICE`](../NOTICE) exist, but no machine-readable provenance register/parser is wired into CI yet. |
| `gate:repolint-debt` | `declared-gap` | No repolint runner or debt baseline is configured. |

## 3. Advisory Probes & Static Checks (Outside `ops/gates.sh`)

| Script | Purpose |
| --- | --- |
| [`ops/check-rust-guardrails.mjs`](check-rust-guardrails.mjs) | Static check for Rust kernel safety invariants. |
| [`ops/audit-repo-truth.mjs`](audit-repo-truth.mjs) | Cross-checks repository documentation against live code metrics and links. |
| [`ops/audit-dead-and-duplicates.mjs`](audit-dead-and-duplicates.mjs) | Static audit for unused exports and duplicate definitions. |
| [`ops/jsonl-fsync-contract-probe.sh`](jsonl-fsync-contract-probe.sh) | Advisory probe checking TS/Rust JSONL `fsync`-on-append behavior (not a power-loss durability proof). |
| [`ops/landlock-probe.sh`](landlock-probe.sh) | Probes Linux host Landlock LSM availability. |

## 4. Maintenance Rules

- Move a row from `declared-gap` to `runnable` in the **same commit** that wires it into `ops/gates.sh`.
- Keep every `declared-gap` reason concrete so contributors know what surface is missing.
- When `ops/gates.sh` adds, renames, or removes a step, update Section 1 in the same change.
