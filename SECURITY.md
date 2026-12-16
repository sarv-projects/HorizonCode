# Security Policy

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately using **GitHub Security Advisories** (the repository's Security tab -> "Report a vulnerability"). If private advisories are unavailable on a fork or mirror, contact the repository maintainers directly with:

- A clear description of the issue and affected component (`kernel/`, `app/`, `bin/`, or `ops/`).
- Minimal reproduction steps or a proof of concept.
- The impact on the trust boundary (for example: workspace escape, policy bypass, credential leakage, or receipt tampering).

We aim to acknowledge reports promptly and coordinate a fix before public disclosure.

## Trust Model Summary

HorizonCode separates untrusted workspace content from user-owned trust-boundary controls:

- **No workspace `.env` auto-loading**: The launchers (`bin/hzcode`, `bin/hzcode.cmd`, `bin/hzcode.ps1`) and `--worktree` re-exec invoke Bun with `--no-env-file`. The user env loader separately checks the file outside the workspace. It checks Unix owner and mode or Windows ACLs before reading. Compiled artifact environment handling needs its own acceptance test.
- **Rust kernel guard & receipts**: Eligible kernel-owned effects (including `SessionStore` SQLite writes via `sqlite.exec` OwnerLog) are admitted by Guard and recorded in injective, fail-closed hash-chained event and receipt ledgers. Tool execution and audit coverage depend on effect type, platform, and active posture. See [the release audit](./AUDIT.md#remediation-addendum-2026-12-16) for verified paths.
- **Fail-closed fallback & kernel pin**: If the Rust kernel is missing, rejected by a configured pin, or unpinned under default `HZ_KERNEL_PIN=auto`, HorizonCode refuses to enter `trusted` mode and defaults to read-only `untrusted` mode unless EffectHost is off and the user explicitly passes `--allow-untrusted`. Pin the binary via `HZ_KERNEL_SHA256` or `kernel/kernel.sha256` (`kernel/kernel.sha256.win32` on Windows), use `HZ_KERNEL_PIN=require` to fail hard on missing pins, or set `HZ_KERNEL_PIN=off` only for explicit unpinned local development.
- **Sandbox helper integrity & honest scope**: Sandbox helper binaries (`hz-sandbox-exec` on Linux, `hz-sandbox-exec.exe` on Windows) undergo a live canary check capturing their SHA-256 digest, which is re-verified immediately before every sandboxed spawn. `--worktree` isolates git working trees, not OS processes. HorizonCode does not claim full OS-level sandboxing across all platforms; use `hzcode doctor` for capability diagnostics and the release audit for enforcement verified through actual child launches.
