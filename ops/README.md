# Operations & Build Scripts (`ops/`)

Scripts in this directory are organized into two groups:

## Public Build, Install & Verification Scripts

| Script | Purpose |
| --- | --- |
| `build-binary.sh` / `build-binary.ps1` | Compile standalone `hzcode` binary alongside Rust kernel binaries (`hz-kernel`, `hz-sandbox-exec`, `hz-pty-daemon`). |
| `install.sh` / `install.ps1` | Local build-and-install script with automatic idempotent `PATH` configuration and SHA-256 kernel pin verification. |
| `gates.sh` | Primary local & CI verification gate suite (Rust tests, release build, kernel selftest, Bun typecheck, unit tests, and doc checks). |
| `gate-catalogue.md` | Index of verification gates enforced in `gates.sh`. |
| `install-ci.sh` | CI toolchain bootstrap helper. |

## Internal CI, Audit & Kernel Diagnostic Probes

| Script | Purpose |
| --- | --- |
| `audit-repo-truth.mjs` | Verifies documentation counts against live source truth. |
| `audit-dead-and-duplicates.mjs` | Static audit for unused exports and duplicate definitions. |
| `check-rust-guardrails.mjs` | Verifies Rust kernel safety invariants. |
| `landlock-probe.sh` | Linux Landlock LSM availability probe. |
| `jsonl-fsync-contract-probe.sh` | Advisory durability probe for JSONL `fsync` behavior. |
| `netns-*-probe.sh` / `usernetns-direct-tcp-denial-smoke.sh` | Linux network-namespace and veth egress diagnostic probes referenced by `hzcode doctor`. |
| `nvidia-smoke.sh` / `nvidia-chat-probe.sh` | Optional keyed smoke checks for NVIDIA NIM endpoints. |
| `wsl-user-toolchain.sh` | WSL2 user-local toolchain helper. |
| `generate-backlog-traceability.py` | Internal backlog traceability generator. |
