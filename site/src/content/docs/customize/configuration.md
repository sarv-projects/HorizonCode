---
title: Configuration & .hz/ Layout
description: Complete reference for HorizonCode's project (.hz/) and user-level configuration files, hooks, MCP servers, themes, credentials, and managed policies.
---

HorizonCode separates **project-scoped configuration** (checked into or scoped to your repository under `.hz/`) from **user-level configuration and credentials** (stored outside the repository in your home config directory and OS keyring).

## Repository `.hz/` directory anatomy

| Path | Scope | Purpose |
| --- | --- | --- |
| `.hz/hzcode.json` | Project | Default model, provider, permission mode, UI preferences, and workspace behavior |
| `.hz/mcp.json` | Project | Project-specific Model Context Protocol (MCP) server definitions (`stdio` / HTTP) |
| `.hz/hooks.json` | Project | Lifecycle hooks (`pre-tool`, `post-tool`, `session-start`, etc.) mediated through the runtime |
| `.hz/providers.json` | Project / User | Custom OpenAI-compatible endpoints, base URLs, and provider overrides |
| `.hz/skills/` | Project | Reusable domain skills (`SKILL.md`) surfaced via `@` mentions and `/skill` |
| `.hz/themes/*.json` | Project / User | Custom TUI JSON color themes loaded alongside the 38+ built-in themes |
| `.hz/plans/` | Project (local) | Saved plan artifacts produced during `/mode plan` workflows |
| `.hz/state/` | Local (gitignore) | Kernel-managed SQLite state, receipts, and automatic Markdown transcripts (`.hz/state/transcripts/<session-id>.md`) |

> **Security boundary:** HorizonCode never automatically reads untrusted `.env` files from arbitrary repositories. Always store API keys and OAuth tokens via `hzcode login` or `/connect`, which persist credentials to your OS keyring (Windows Credential Manager, macOS Keychain, Linux `secret-tool`) with an automatic `0600` SQLite fallback (`credentials.db`).

## Core `hzcode.json` example

HorizonCode publishes a JSON Schema at `config.json` on the documentation site (and in `app/schema/hzcode.schema.json`) for inline autocompletion and validation in VS Code, Cursor, Zed, and JetBrains IDEs.

```json
{
  "$schema": "./app/schema/hzcode.schema.json",
  "provider": "openai",
  "model": "gpt-5-codex",
  "permissionMode": "default",
  "theme": "dark"
}
```

You can also edit common settings interactively without touching JSON by running `/config` inside the TUI.

## Enterprise & Managed Policy (`hzManagedPolicy`)

Organizations can enforce workspace-wide guardrails via `hzManagedPolicy` rules, supporting wildcard patterns for allowed or denied providers, models, tools, and MCP servers, as well as `{identity:<id>}` shared authentication header templates for corporate gateways. See [Policies & Governance](/HorizonCode/security/policies-and-governance/) for full syntax and examples.

- **Deny-first precedence:** Kernel hard denies and managed policy denials cannot be overridden by `--permission-mode bypass-permissions` or local project files.
- **Deterministic auditing:** Policy decisions are recorded alongside tool invocations in the session's hash-chained receipt log (`hzcode session verify <id>`).

## Useful environment variables

| Variable | Default | Effect |
| --- | --- | --- |
| `HZ_KERNEL_PIN` | `auto` | Controls SHA-256 verification of the compiled `hz-kernel` binary against `kernel/kernel.sha256` (or `.win32`) |
| `HZ_MARKDOWN_TRANSCRIPT` | `1` | Mirrors every session to `.hz/state/transcripts/<session-id>.md` (set `0` to disable) |
| `HZ_VERBOSE_NOTICES` | unset | Set to `1` to display low-level kernel and runtime diagnostic notices in chat |
| `HZ_DEBUG` | unset | Set to `1` for verbose debug logging |

## Migrating existing configs

Run `/import` inside the TUI to scan and idempotently import project rules, MCP server definitions, and skills from existing Claude Code, Codex, or OpenCode directories into `.hz/`.
