---
title: Editors, LSP & Protocols
description: Language Server Protocol diagnostics, MCP integrations, and interactive PTY sessions in HorizonCode.
---

HorizonCode integrates with the same developer protocols your editor uses so it can verify types, symbols, and external tools directly from the terminal.

## Language Server Protocol (LSP) & Code Navigation

Rather than relying on regex guesses alone, HorizonCode connects to language servers and AST tooling:

- **`lsp` / `lint`**: Collects real compiler and language-server diagnostics (type errors, missing imports, unresolved symbols) after edits.
- **`code_navigate`**: Jumps to symbol definitions and finds all references across the workspace.
- **`ast_search` & `ast_edit`**: Performs structural AST pattern matching and replacements with metavariables, avoiding brittle regex rewrites.
- **`repo_map`**: Builds a ranked structural map of top exported definitions per file so the agent understands large repositories quickly.

## Interactive Terminals (PTY)

For tools that require a real terminal — test watchers, dev servers, REPLs, or interactive CLIs — HorizonCode provides:

- **`shell`**: One-shot commands returning exit code and combined output.
- **`shell_bg`**: Long-running background jobs with polling, log tailing, and clean termination.
- **`shell_session`**: Full PTY-backed interactive terminal sessions (`start`, `write` stdin, `resize`, `close`).

## Model Context Protocol (MCP)

HorizonCode acts as an MCP client, allowing you to plug in external tools and data sources (browsers, databases, issue trackers, cloud APIs) without modifying HorizonCode's core codebase. See [Instructions, MCP & Skills](/HorizonCode/customize/instructions-mcp-skills/) for configuration details.

## ACP v2 Server (IDE Hosts)
- **Stdio NDJSON**: Run `hzcode acp` to expose the ACP v2 agent over stdin/stdout, framed via `app/src/core/cancel-safe-line-reader.ts` (`createLineFramer`, 16 MiB line cap) with workspace containment (`isAcpCwdContained`), `MAX_ACP_SESSIONS = 64`, and `MAX_ACP_INFLIGHT_PROMPTS = 16`.
- **Multi-Client HTTP / SSE**: Run `hzcode acp --http [--host <addr>] [--port <n>]` to serve `POST /acp/rpc`, `GET /acp/events[?sessionId=<id>]`, and `GET /acp/health` with constant-time Bearer authentication.

## Loopback Daemon & Single-Attach Servers
- **`hzcode daemon [--port <n>] [--host <addr>]`** (default `127.0.0.1:4096`): Loopback HTTP/WebSocket daemon (`app/src/core/daemon-server.ts`) with Bearer auth (`?token=` on `/ws` upgrade only) and per-session turn serialization via `SessionRunCoordinator` (`app/src/core/session-run-coordinator.ts`).
- **`hzcode serve`**: Single-attach NDJSON JSON-RPC server over stdio.
