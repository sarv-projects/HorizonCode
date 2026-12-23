---
title: Permission Modes
description: Control how HorizonCode approves file writes, shell commands, and MCP calls.
---

HorizonCode provides six permission modes so you can match autonomy to the task. Switch anytime via `--permission-mode <mode>` at startup or `/mode <mode>` inside chat.

| Mode | File edits | Shell & MCP | Notes |
|---|---|---|---|
| `default` | Prompt (`y` / `n` / `a`) | Prompt (`y` / `n` / `a`) | Safest interactive default; `a` ("always") mints a target-scoped session lease |
| `plan` | Staged in memory | Read-only only | Inspect staged diffs with `/changes`, then `/apply` or `/discard` |
| `accept-edits` | Auto-approved in workspace | Prompt | Fast iteration on code while still gating shell and external tools |
| `full-auto` | Auto-approved in workspace | AST-checked read-only shell commands and configured MCP startup auto-approved; other shell, network and push operations stay guarded | **Bounded Autonomy** — shell auto-approval requires a working OS sandbox; it refuses to run if confinement cannot be verified |
| `read-only` | Refused | Refused | Safe for auditing unfamiliar repositories or CI analysis |
| `bypass-permissions` | Auto-approved | Auto-approved | Opt-in escape hatch for throwaway containers/CI; emits a loud warning and audit receipts while **kernel hard denies still remain enforced** |

## CLI aliases

```bash
# Bounded Autonomy: long uninterrupted runs inside the workspace sandbox
hzcode --permission-mode full-auto

# Plan mode (stage changes before writing)
hzcode --permission-mode plan

# Auto-approve workspace edits
hzcode --permission-mode accept-edits

# Opt-in escape hatch for throwaway containers / CI (alias: --dangerously-skip-permissions)
hzcode --permission-mode bypass-permissions
hzcode --dangerously-skip-permissions
```

Full-auto shell admission uses the parser-backed read-only command allowlist (not
a raw-text denylist). Even an allowed shell command is launched only after the
workspace filesystem sandbox passes its live check; if the helper or host cannot
provide that boundary, the command is refused rather than run unconfined.

## One-key approval cards

In rich TTY mode, interactive approvals appear as bordered cards showing the tool, target, risk level, and diff preview:

- `y` — approve once
- `a` — approve and mint a scoped session lease for this target
- `n`, `Enter`, or `Esc` — deny (fail-closed; type-ahead is cleared before keys are accepted)

## Plan mode workflow

Toggle plan mode with `/plan` (or `Shift+Tab`):

1. Ask HorizonCode to design and implement a change—edits are staged instead of written to disk.
2. Run `/changes` to review the unified diff of every staged file.
3. Run `/apply` to write all staged edits through the guard, or `/discard` to drop them cleanly.
