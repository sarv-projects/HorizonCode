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
- **Rust kernel guard & receipts**: Eligible kernel-owned effects are admitted by Guard and use the kernel event and receipt chains. Tool execution and audit coverage depend on effect type, platform, and active posture. See [the release audit](./AUDIT.md#desktop-release-audit-2026-12-05) for paths verified so far.
- **Fail-closed fallback**: If the Rust kernel is missing or a configured pin is rejected, HorizonCode defaults to read-only mode unless EffectHost is off and the user explicitly passes `--allow-untrusted`. Default auto pin mode accepts a missing expected digest. Set `HZ_KERNEL_PIN=require` to require one.
- **Honest scope**: `--worktree` isolates git working trees, not OS processes. HorizonCode does not claim full OS-level sandboxing across all platforms; use `hzcode doctor` for capability diagnostics and the release audit for enforcement verified through actual child launches.
