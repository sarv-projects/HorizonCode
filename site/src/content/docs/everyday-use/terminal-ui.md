---
title: Terminal UI & Slash Commands
description: Interactive TUI layout, status bar indicators, keyboard shortcuts, and slash commands in HorizonCode.
---

HorizonCode launches into its full-canvas interactive terminal UI (Studio TUI) by default on TTYs when run without `--print` / `-p`. Pass `--minimal` / `--scrollback` (or set `HZ_TUI_MODE=scrollback`) for the lightweight native scrollback prompt, or `--fullscreen` / `--tui-mode fullscreen-experimental` for the alternate fullscreen layout. Modal pickers isolate stdin cleanly via `stdin-exclusive.ts` (`withExclusiveStdin`).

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
| `/model` | Open the interactive model picker (filter, switch Connected / Free / All scope, capability strip, favorite, or connect a provider). |
| `/connect` | Connect providers via API key, built-in OAuth/Device Flow (GitHub Copilot, Google, OpenAI, Anthropic), or OpenCode Free models. |
| `/theme [id]` | Live-preview and switch between 34 built-in JSON theme presets (`tokyonight`, `dracula`, `catppuccin`, `gruvbox`, `rosepine`, etc.) plus `auto`/`dark`/`light`/`mono` modes and custom `~/.config/horizon/themes/*.json` or `.hz/themes/*.json`. |
| `/config` | Interactive configuration modal (theme, model, effort, mode, agent, Vim mode, OS keyring status, and `/import`). |
| `/vim [on\|off]` | Toggle modal Vim editing (`INSERT` / `NORMAL`, motions, `dd`/`dw`/`x`/`A`/`I`) in the composer. |
| `/diff` | Open the split-pane workspace diff viewer (file tree + scrollable hunks). |
| `/timeline` | Browse session turns to jump, fork, or rewind the transcript view. |
| `/find [query]` | Fuzzy-search conversation messages and jump straight to matches. |
| `/import` | Discover and idempotently migrate rules, MCP servers, and skills from Claude Code, Codex, and OpenCode. |
| `/new` (`/clear`) | Start a fresh session (`/clear` is available in Studio TUI; `/new` is registered across all TUI modes). |
| `/rewind [n]` | Restore workspace files from a checkpoint (opens `/timeline` in Studio TUI). |
| `/whats-new` (`/changelog`) | Show release highlights for the current HorizonCode version (Studio TUI). |
| `/away` (`/recap`) | Generate a 2–3 line "where you left off" recap from the warmed session cache prefix (Studio TUI). |
| `/sessions` | List, resume, or fork saved sessions. |
| `/unknown reconcile` | Reconcile or clear an active effect-reconcile block latch. |
| `/quit` / `/exit` | Exit the TUI cleanly. |

## Interactive Pickers, `@` Mentions & Diagnostics

- **Model Picker (`/model`)**: Use `↑`/`↓` to navigate, type to fuzzy-filter by model or provider, inspect the capability/context strip (`Text, Image · 200K · Reasoning`), press `Tab` to cycle **connected**, **free**, and **all** scopes, `Ctrl+A` to jump straight to `/connect`, `Ctrl+F` to favorite a model, and `Esc` to cancel.
- **Unified `@` Mention Popup**: Type `@` in the composer to fuzzy-pick workspace files, `.hz/skills/`, and configured MCP servers/tools inline.
- **OS Keyring Credential Storage**: OAuth tokens are stored in the OS keyring (Windows Credential Manager, macOS Keychain, Linux `secret-tool`) when available, with automatic fallback to `0600` SQLite (`credentials.db`).
- **Clean Transcript by Default**: Low-level kernel/runtime diagnostic notices are suppressed from normal chat output unless you enable verbose notices (`HZ_VERBOSE_NOTICES=1` or `HZ_DEBUG=1`).
- **Markdown Transcripts**: Conversations are automatically mirrored to `.hz/state/transcripts/<session-id>.md` (set `HZ_MARKDOWN_TRANSCRIPT=0` to disable).
