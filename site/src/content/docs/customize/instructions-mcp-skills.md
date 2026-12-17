---
title: Instructions, MCP & Skills
description: Customize HorizonCode with AGENTS.md instruction files, hooks, MCP servers, and reusable skills.
---

HorizonCode adapts to your repository's conventions and tooling through four layers: instruction files, skills, hooks, and MCP servers.

## Instruction Files (`AGENTS.md`)

Place an `AGENTS.md` file at your repository root (or inside nested subdirectories) to define project conventions, build/test commands, coding standards, and architectural boundaries.

- **Hierarchical Discovery**: HorizonCode loads root instructions and nearer directory-level instruction files as it works in a folder.
- **Precedence**: Direct user instructions in the current turn always override `AGENTS.md` rules.
- **Verification**: Run `bun run app/src/main.ts --show-prompts` to inspect the exact system prompt and instruction files loaded for your workspace.

## Skills

Skills package reusable domain workflows and slash-invoked capabilities (for example `/code-review`, `/release-check`, or `/test-triage`).

- Skills are discovered from your workspace (`.hz/skills/`) and user skill directories and surfaced inside the agent's prompt catalog.
- Invoke any discovered skill directly in chat with `/<skill-name>` (such as `/code-review` or `/test-triage`) to load its instructions and workflow.

## MCP Servers & Hooks

HorizonCode connects to external Model Context Protocol (MCP) servers and workspace `hooks.json` definitions:

- **Kernel-Routed MCP & Hooks**: When `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` (default under EffectHost-on), `hooks.json` and MCP tool invocations route through the EffectHost kernel OwnerLog rather than ambient Bun execution.
- **Tool List Refresh**: HorizonCode polls MCP `list_changed` updates on an interval (`HZ_MCP_LIST_CHANGED_POLL_MS=500` by default; set to `0` to disable polling).
