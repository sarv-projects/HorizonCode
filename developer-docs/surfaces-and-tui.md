# Surfaces & TUI

## Execution Surfaces

1. **Interactive TUI** (`app/src/tui/`): Full-canvas **Studio TUI** by default on TTYs (plus lightweight scrollback via `--minimal` / `--scrollback` or `HZ_TUI_MODE=scrollback`, and `--fullscreen` / `--tui-mode fullscreen-experimental`), with live status bar (`default / plan / accept-edits / full-auto / read-only / bypass-permissions`), single-key approval cards, `/model`, `/connect`, `/diff`, `/rewind`, `/sessions`, `/whats-new` (`release-highlights.ts`), and `/away` (`memory/away-summary.ts`). Modal/picker input isolation is enforced via `stdin-exclusive.ts` (`withExclusiveStdin` in `interactive.ts` and `fullscreen-chat.ts`).
2. **Headless CLI** (`-p` / `--print`): Single-turn or piped stdin execution for scripts and CI (`--permission-mode plan` for read-only audits).
3. **ACP v2 Server** (`app/src/core/acp-server.ts`, `acp-agent.ts`): Editor/IDE integration via `hzcode acp` (stdio NDJSON framed by `cancel-safe-line-reader.ts` `createLineFramer`, 16 MiB cap) or `hzcode acp --http [--host <addr>] [--port <n>]` (HTTP JSON-RPC + SSE with constant-time Bearer auth).
4. **Daemon, Single-Attach & Web Surfaces**: `hzcode daemon` (`app/src/core/daemon-server.ts`, loopback HTTP/WS using `session-run-coordinator.ts` for per-session turn serialization), `hzcode serve` (stdio NDJSON single-attach), plus `hzcode web` and `hzcode share`.
4. **Interactive PTY Daemon** (`kernel/src/bin/hz_pty_daemon/`, `app/src/core/pty-daemon-client.ts`): Cross-platform PTY backing for `shell_session`.

## Diagnostic Hygiene

- Verbose kernel startup notices (`[effect-host-kernel]`, `[r170]`, `[r172]`, `[guard.g1.wire]`, etc.) are suppressed from normal TUI chat output unless `HZ_VERBOSE_NOTICES=1` or `HZ_DEBUG=1` is set.
- Windows runtime paths normalize `detectShell` (`pwsh.exe` / `powershell.exe`), UTF-8 glyph rendering, and path shortening cleanly.
