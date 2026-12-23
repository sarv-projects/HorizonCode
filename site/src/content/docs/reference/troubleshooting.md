---
title: Troubleshooting & FAQ
description: Solutions for common HorizonCode startup, model picker, Windows terminal, and kernel reconcile issues.
---

## `/model` shows `no providers connected yet`

By default, `/model` opens in **`[connected]`** scope so you only see models from providers with configured credentials.

- Press **`Ctrl+A`** (or run `/connect`) to add an API key or OAuth login for a provider.
- Press **`Tab`** to cycle between **`Connected`**, **`Free`**, and **`All`** scopes.
- Or export a provider API key in your shell (e.g., `NVIDIA_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) and restart HorizonCode.

## Status bar shows `BLOCK resource` (Effect Reconcile Latch)

When the EffectHost kernel detects unpaired mutating receipts or open `UNKNOWN` effects in the active session, HorizonCode latches mutating tools to prevent unverified writes.

1. Run `/unknown reconcile` (or `/unknown reconcile --probe` once the workspace is clean) to inspect and clear the latch.
2. If you intentionally need to override after reviewing the ledger, run `/unknown release` (in Studio TUI, `/unknown` and `/reconcile` run reconciliation and auto-release once clean; use `--scrollback` or `hzcode effect reconcile` for direct subcommand control).

## Kernel starts in `untrusted` mode (`HZ_KERNEL_PIN=auto`)

Under default `HZ_KERNEL_PIN=auto`, HorizonCode refuses to enter `trusted` mode if the `hz-kernel` binary has no verified SHA-256 pin.

1. Pin the compiled binary in `kernel/kernel.sha256` (`kernel/kernel.sha256.win32` on Windows) or export `HZ_KERNEL_SHA256=<64-hex-sha256>`.
2. For explicit unpinned local development only, set `HZ_KERNEL_PIN=off`.

## Too many `[effect-host-kernel]` or `[guard]` notices in chat

Normal interactive runs hide internal kernel startup notices by default. If you see them in your transcript, check whether `HZ_VERBOSE_NOTICES=1` or `HZ_DEBUG=1` is set in your environment.

## `--mock` fails or refuses to start

The mock provider is gated for offline demos and tests behind `HZ_ALLOW_MOCK_PROVIDER=1`. Run:

```bash
HZ_ALLOW_MOCK_PROVIDER=1 hzcode --mock
```

When `HZ_ALLOW_MOCK_PROVIDER=1` is set with `--mock`, HorizonCode automatically ignores `HZ_MODEL` and selects `mock-1` on the built-in mock provider so offline smoke tests work regardless of your shell environment.

## Windows PowerShell / Terminal Tips

- Use **Windows Terminal** with UTF-8 enabled so status glyphs (`◆`, `⑂`, `◑`) render cleanly.
- HorizonCode automatically detects `pwsh.exe` / `powershell.exe` on Windows when `SHELL` is not set.
- If running scripts in Windows PowerShell 5.1, separate commands with `;` rather than `&&`.
