---
title: Keybinds & Slash Commands
description: Scannable reference for every keyboard shortcut, approval card key, picker control, Vim composer motion, and slash command in HorizonCode.
---

HorizonCode is designed for keyboard-first speed in both the default Scrollback TUI and Fullscreen Studio TUI (`hzcode --fullscreen`).

## Composer & Navigation

| Shortcut | Action |
| --- | --- |
| <kbd>Enter</kbd> | Submit prompt |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> / <kbd>Ctrl</kbd>+<kbd>J</kbd> | Insert newline without submitting |
| <kbd>↑</kbd> / <kbd>↓</kbd> | Navigate prompt history or active picker list |
| <kbd>@</kbd> | Open unified fuzzy popup for workspace files, `.hz/skills/`, and MCP servers/tools |
| <kbd>/</kbd> | Open slash command completion |
| <kbd>Esc</kbd> | Cancel active modal/picker, or switch to `NORMAL` mode when Vim mode is enabled |
| <kbd>Ctrl</kbd>+<kbd>C</kbd> | Cancel current generation / interrupt streaming turn (press twice to exit) |

## Model Picker (`/model`)

| Shortcut | Action |
| --- | --- |
| <kbd>↑</kbd> / <kbd>↓</kbd> | Move selection through models |
| Type any text | Fuzzy-filter by model ID, name, or provider |
| <kbd>Tab</kbd> | Cycle scope between **Connected**, **Free**, and **All** models |
| <kbd>Ctrl</kbd>+<kbd>F</kbd> | Toggle favorite star on the highlighted model |
| <kbd>Ctrl</kbd>+<kbd>A</kbd> | Jump directly to `/connect` to add a provider |
| <kbd>Enter</kbd> | Activate selected model |
| <kbd>Esc</kbd> | Close picker without changing model |

## Approval Cards

When HorizonCode requests permission to write a file or run a command in `default` or `plan` mode, one-key approval cards let you respond without leaving the home row:

| Key | Action |
| --- | --- |
| <kbd>y</kbd> / <kbd>Enter</kbd> | Approve this action once |
| <kbd>a</kbd> | Always allow matching pattern for this session (issues a scoped capability lease) |
| <kbd>n</kbd> / <kbd>Esc</kbd> | Deny this action and return control to the model |

## Vim Composer Mode (`/vim on`)

Toggle modal Vim editing with `/vim on` (or inside `/config`):

| Mode / Key | Action |
| --- | --- |
| <kbd>Esc</kbd> | Switch from `INSERT` to `NORMAL` mode |
| <kbd>i</kbd> / <kbd>a</kbd> / <kbd>I</kbd> / <kbd>A</kbd> | Enter `INSERT` mode (at cursor, after cursor, line start, line end) |
| <kbd>h</kbd> <kbd>j</kbd> <kbd>k</kbd> <kbd>l</kbd> / <kbd>w</kbd> <kbd>b</kbd> <kbd>0</kbd> <kbd>$</kbd> | Cursor and word motions in `NORMAL` mode |
| <kbd>x</kbd> / <kbd>dw</kbd> / <kbd>dd</kbd> | Delete character, word, or line in `NORMAL` mode |

## Slash Commands Reference

### Session & Context

| Command | Description |
| --- | --- |
| `/help` | List all available slash commands and shortcuts |
| `/sessions` | List, resume, or fork saved workspace sessions |
| `/timeline` | Browse session turns to jump, fork, or rewind the transcript |
| `/find [query]` | Fuzzy-search conversation messages and jump to matches |
| `/compact` | Compact conversation history to free context window capacity |
| `/clear` | Clear the active conversation view and start a fresh turn |
| `/export` | Export the current session transcript |
| `/quit` / `/exit` | Exit the TUI cleanly |

### Models, Providers & Configuration

| Command | Description |
| --- | --- |
| `/model` | Open interactive model picker with Connected / Free / All scopes and capability badges |
| `/connect` | Connect providers via API key, OAuth/Device Flow, or OpenCode Free models |
| `/mode [name]` | Switch permission mode (`default`, `plan`, `accept-edits`, `full-auto`, `read-only`, `bypass-permissions`) |
| `/config` | Open interactive settings modal (theme, model, effort, mode, Vim, OS keyring, `/import`) |
| `/theme [id]` | Live-preview and switch among 38+ built-in themes and `.hz/themes/*.json` |
| `/vim [on\|off]` | Toggle Vim modal editing in the composer |
| `/import` | Discover and idempotently migrate rules, MCP servers, and skills from Claude Code, Codex, and OpenCode |

### Code, Diffs & Security

| Command | Description |
| --- | --- |
| `/diff` | Open split-pane workspace diff viewer (file tree + scrollable hunks) |
| `/undo` | Revert the agent's most recent workspace edit |
| `/commit` | Draft and create a clean git commit for staged/workspace changes |
| `/skill [name]` | Invoke or inspect a project skill from `.hz/skills/` |
| `/unknown reconcile` | Reconcile or clear an active effect-reconcile block latch |
