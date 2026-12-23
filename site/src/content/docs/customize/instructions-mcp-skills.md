---
title: Instructions, MCP & Skills
description: Customize HorizonCode with AGENTS.md instruction files, hooks, MCP servers, and reusable skills.
---

HorizonCode adapts to your repository's conventions and tooling through four layers: instruction files, skills, hooks, and MCP servers.

## Instruction Files (`AGENTS.md`)

Place an `AGENTS.md` file at your repository root (or inside nested subdirectories) to define project conventions, build/test commands, coding standards, and architectural boundaries.

- **Hierarchical Discovery**: HorizonCode loads root instructions and nearer directory-level instruction files as it works in a folder.
- **Precedence**: Direct user instructions in the current turn always override `AGENTS.md` rules.
- **Verification**: Run `hzcode --show-prompts` to inspect the exact system prompt and instruction files loaded for your workspace.

## Skills

Skills package reusable domain workflows and slash-invoked capabilities (for example `/code-review`, `/release-check`, or `/test-triage`).

- Skills are discovered in precedence order (lowest to highest): `~/.agents/skills/`, `~/.claude/skills/`, `~/.config/horizon/skills/`, `<workspace>/.claude/skills/`, `<workspace>/.hz/skills/`, and canonical `<workspace>/.hz/state/skills/` (written by `/skill save <name>`). HorizonCode also ships the built-in `execute-plan` skill.
- Invoke any discovered skill directly in chat with `/<skill-name>` (such as `/code-review` or `/test-triage`) to load its instructions and workflow.

## MCP Servers & Hooks

HorizonCode connects to external Model Context Protocol (MCP) servers and workspace `hooks.json` definitions:

- **Kernel-Routed MCP & Hooks**: Under EffectHost-on, mutating `mcp.invoke` fails closed unless routed through EXTENDED kernel stdio (`HZ_EFFECT_HOST_KERNEL_EXTENDED`). Workspace `hooks.json` files are ignored until explicitly trusted (`trustedWorkspaceHooks`). Inspect servers with `hzcode mcp list` or refresh schemas in-session with `/mcp refresh`.
- **Tool List Refresh**: HorizonCode polls MCP `list_changed` updates (`HZ_MCP_LIST_CHANGED_POLL_MS` defaults to `2000` ms when unset, with a tighter default under EffectHost-on; set `0` to disable), supplemented by `fs.watch` push-wake and manual `/mcp refresh`.
