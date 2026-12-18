---
title: Terminal UI & Slash Commands
description: Interactive TUI layout, status bar indicators, keyboard shortcuts, and slash commands in HorizonCode.
---

HorizonCode launches into an interactive terminal UI (TUI) by default when run without `--print` / `-p`.

## Layout & Status Bar

At the bottom of the terminal, the status bar summarizes your active session state at a glance:

```text
ACT · eh:require · egress:advisory · minimaxai/minimax-m3.1-flash · nvidia · ◑ 4% · 12k/262k · ⑂ main
```

| Segment | Meaning |
| --- | --- |
| `ACT` / `PLAN` / `ASK` / `AUTO` | Current permission mode (`/mode`). |
| `BLOCK resource` | Shown when an effect-reconcile latch blocks mutating tools until cleared via `/unknown reconcile`. |
| `eh:require` / `eh:off` | EffectHost kernel enforcement level. |
| `egress:advisory` | Shell network egress policy status (advisory/observe — shell-net egress is not kernel-enforced). |
| Model & provider | Active model ID and provider name (`/model`). |
| Context gauge (`◑ 4% · 12k/262k`) | Current token usage against the model's context window. |
| `⑂ main` | Current Git branch in the workspace. |

## Key Slash Commands

Type `/` in the prompt to run built-in commands:

| Command | Description |
| --- | --- |
| `/help` | List all available slash commands and shortcuts. |
| `/mode [name]` | Switch permission mode (`default`, `plan`, `accept-edits`, `full-auto`, `read-only`, `bypass-permissions`). |
| `/model` | Open the interactive model picker (filter, switch scope, favorite, or connect a provider). |
| `/connect` | Configure API keys or provider credentials. |
| `/compact` | Compact conversation history to free context window space. |
| `/clear` | Clear the current conversation view and start fresh. |
| `/undo` | Undo the agent's most recent workspace edit. |
| `/diff` | Inspect uncommitted workspace changes. |
| `/sessions` | List, resume, or fork saved sessions. |
| `/unknown reconcile` | Reconcile or clear an active effect-reconcile block latch. |
| `/quit` / `/exit` | Exit the TUI cleanly. |

## Interactive Pickers & Diagnostics

- **Model Picker (`/model`)**: Use `↑`/`↓` to navigate, type to fuzzy-filter by model or provider, press `Tab` to toggle between **connected only** and **all providers**, `Ctrl+A` to jump straight to `/connect`, `Ctrl+F` to favorite a model, and `Esc` to cancel.
- **Clean Transcript by Default**: Low-level kernel/runtime diagnostic notices are suppressed from normal chat output unless you enable verbose notices (`HZ_VERBOSE_NOTICES=1` or `HZ_DEBUG=1`).
- **Markdown Transcripts**: Conversations are automatically mirrored to `.hz/state/transcripts/<session-id>.md` (set `HZ_MARKDOWN_TRANSCRIPT=0` to disable).
