# Kernel & Guard G1

## Authority Separation

- TypeScript (`app/src/`) owns LLM orchestration, context assembly, and TUI rendering.
- Rust (`kernel/src/` → `hz-kernel`) owns policy evaluation (`deny > lease > ask`), target-bound leases, sandboxing, and hash-chained receipt persistence.

## EffectHost Spine Invariants

- When a trusted `hz-kernel` binary is present, HorizonCode defaults to `HZ_EFFECT_HOST_KERNEL=require` and `HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK=1`.
- **Kernel Pin Verification (`HZ_KERNEL_PIN`)**: Under default `auto` mode, `KernelClient.start()` refuses to enter `"trusted"` mode if no binary digest pin (`HZ_KERNEL_SHA256` or `kernel/kernel.sha256` / `kernel/kernel.sha256.win32`) is present, falling back to `"untrusted"`. Use `HZ_KERNEL_PIN=require` to fail hard on missing pins, or `HZ_KERNEL_PIN=off` only for explicit unpinned local dev.
- `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` routes `hooks.json` and MCP tool invocations through the kernel `OwnerLog`.
- `HZ_R170_SQLITE_BARRIER=1` and `HZ_R172_REQUIRE_KEYED=1` enforce SQLite mutator latches and keyed v2 issuer stamps on guarded receipts. `SessionStore` SQLite writes route through the kernel `sqlite.exec` primitive (`sessionStoreMutationIsOwnerLog() === true` when trusted under EffectHost).
- `HZ_HUMAN_PRINCIPAL_STRICT=1` and `HZ_HUMAN_CRYPTO_PRINCIPAL=1` bind interactive approvals to a local human principal signature (`humanSig`).

## Sandbox Helper & Audit Ledger Integrity

- **Cross-Platform Sandbox Canary & Digest Re-Verification**: `probeSandboxExec` (`app/src/core/sandbox-spawn.ts`) discovers `hz-sandbox-exec` (Linux) or `hz-sandbox-exec.exe` (Windows), runs a live canary check (`-- cmd.exe /C exit 0` on Windows), and records the helper's SHA-256 digest. `owned-spawn.ts` re-verifies `verifySandboxHelperDigest` immediately before every sandboxed spawn to prevent post-canary binary substitution.
- **Injective Event-Stream Naming & Fail-Closed Chain Reads**: `EventLog::sanitize` (`kernel/src/eventlog.rs`) and TS receipt helpers (`kernel-receipts.ts`, `session-kernel-reconcile.ts`) use injective percent-encoding (`%`, `:`, `/`, `\`, reserved/control bytes; rejecting `..`) so distinct streams never collide on disk. `read_lines` and `read_head` treat only `ErrorKind::NotFound` as an empty chain and fail closed on permission or I/O errors.
- **Race-Safe Receipt Issuer Key Init**: `ReceiptIssuer::load_or_create` (`kernel/src/receipt_issuer.rs`) handles concurrent initialization races by falling back to `read_key_file(&path)` if another process created the key first.

## Shell Policy & Crash Recovery

- **Tri-State Shell Parser & `cd && git` Guard**: `kernel/src/execpolicy.rs` evaluates compound shell strings into tri-state decisions (`Allowed` / `Denied` / `NeedsAsk`), applies asymmetric ALLOW/DENY wrapper and env normalization (`env`, `sudo`, `command`, `exec`, `bash -c` / `sh -c`), and guards `cd && git` chains so directory-changing prefixes cannot smuggle unapproved git mutations.
- **Torn-Tail & Corrupt-DB Recovery**: Event-log and SQLite recovery routines (`recover_torn_tail` and `replace_corrupt_database`) quarantine damaged tails or corrupt database files without silently discarding valid chain history.

## Windows Build, Confinement Probe & Release Packaging

- **Windows Binary Builds**: `ops/build-binary.ps1` compiles standalone Windows binaries (`hz-kernel.exe`, `hz-sandbox-exec.exe`, `hz-pty-daemon.exe`, and `dist/hzcode.exe`) and refreshes `kernel/kernel.sha256.win32`.
- **Release Workflow**: `.github/workflows/release.yml` packages cross-platform release artifacts and binary SHA-256 manifests.
- **Confinement & PTY Helpers**: `hz-sandbox-exec.exe --probe` reports active Windows confinement primitives (Restricted Token, Low IL, Job Object, capability SID / DACL rules), and `hz-pty-daemon.exe` backs restart-surviving PTY sessions where host ConPTY probe checks succeed.
- **Windows DOS-Device Confinement & Rust Guardrails**: `kernel/src/sandbox_path_verify.rs` blocks Windows reserved DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, including extension/ADS variants) during sandbox path re-verification. Supply-chain and lint guardrails are enforced via `kernel/deny.toml`, `kernel/deps-allow.txt` (84 crates), `kernel/clippy.toml` (`disallowed-methods`), and `ops/check-rust-guardrails.mjs`. `hz-pty-daemon`, `hz-sandbox-exec`, and `tests/sandbox_exec.rs` compile with zero Clippy warnings on Windows, and `kernel/kernel.sha256.win32` tracks the release `hz-kernel.exe` digest.

## Hardening & Policy Controls
- **Canonical Path Containment (`app/src/core/path-containment.ts`)**: Shared `normalizePathSlashes`, `isPathInsideRoot`, and `isSamePath` helpers (used across `daemon-server.ts`, `session.ts`, `write.ts`, `apply-patch.ts`, `change-journal.ts`, and `undo.ts`) prevent Windows/POSIX path-traversal and case-mismatch drift.
- **Bounded Shell AST Scanning (`app/src/core/shell-scan.ts`)**: Enforces `MAX_INPUT_LENGTH = 64 KiB`, `MAX_NESTING_DEPTH = 32`, `PARSE_TIMEOUT_MS = 50`, and `MAX_NODES = 50_000`, returning `opaque: true` on any cap hit so `shell-parse.ts` and `command-guard.ts` fail closed.
- **Workspace Hook Trust Gate (`app/src/core/hooks.ts`)**: Workspace `hooks.json` files are ignored unless `trustedWorkspaceHooks` is granted in the workspace trust record (`app/src/core/trust.ts`).
- **Signed Managed Policy (`kernel/src/managed_policy.rs`)**: `hzManagedPolicy` verifies an Ed25519-signed envelope (`key_id`, `payload_sha256`, `expires_at`) around `policy.json` against `HZ_MANAGED_POLICY_PUBKEYS`.
