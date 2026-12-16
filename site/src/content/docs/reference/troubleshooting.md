---
title: Troubleshooting & FAQ
description: Solutions for common HorizonCode startup, model picker, Windows terminal, and kernel reconcile issues.
---

## `/model` shows `no providers connected yet`

By default, `/model` opens in **`[connected only]`** scope so you only see models you can call immediately.

- Press **`Ctrl+A`** (or run `/connect`) to add an API key for a provider.
- Press **`Tab`** to toggle to **`[all providers]`** and browse the full catalog.
- Or export a provider API key in your shell (e.g., `NVIDIA_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) and restart HorizonCode.

## Status bar shows `BLOCK resource` (Effect Reconcile Latch)

When the EffectHost kernel detects unpaired mutating receipts or open `UNKNOWN` effects in the active session, HorizonCode latches mutating tools to prevent unverified writes.

1. Run `/unknown reconcile` (or `/unknown reconcile --probe` once the workspace is clean) to inspect and clear the latch.
2. If you intentionally need to override after reviewing the ledger, run `/unknown release`.

## Too many `[effect-host-kernel]` or `[guard]` notices in chat

Normal interactive runs hide internal kernel startup notices by default. If you see them in your transcript, check whether `HZ_VERBOSE=1` is set in your environment or `--verbose` was passed on the command line.

## `--mock` fails when `HZ_MODEL` is set

Update to the latest `main` branch: `--mock` automatically ignores `HZ_MODEL` and selects `mock-1` on the built-in mock provider so offline smoke tests work regardless of your shell environment.

## Windows PowerShell / Terminal Tips

- Use **Windows Terminal** with UTF-8 enabled so status glyphs (`◆`, `⑂`, `◑`) render cleanly.
- HorizonCode automatically detects `pwsh.exe` / `powershell.exe` on Windows when `SHELL` is not set.
- If running scripts in Windows PowerShell 5.1, separate commands with `;` rather than `&&`.
