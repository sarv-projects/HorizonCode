# Surfaces & TUI

## Execution Surfaces

1. **Interactive TUI** (`app/src/tui/`): Scrollback-native terminal interface with live status bar (`default / plan / accept-edits / full-auto / read-only / bypass-permissions`), single-key approval cards, `/model`, `/connect`, `/diff`, `/undo`, and `/sessions`.
2. **Headless CLI** (`-p` / `--print`): Single-turn or piped stdin execution for scripts and CI (`--permission-mode plan` for read-only audits).
3. **ACP Server** (`app/src/core/acp-server.ts`, `acp-agent.ts`): Editor/IDE integration over structured JSON-RPC.
4. **Interactive PTY Daemon** (`kernel/src/bin/hz_pty_daemon/`, `app/src/core/pty-daemon-client.ts`): Cross-platform PTY backing for `shell_session`.

## Diagnostic Hygiene

- Verbose kernel startup notices (`[effect-host-kernel]`, `[r170]`, `[r172]`, `[guard.g1.wire]`, etc.) are suppressed from normal TUI chat output unless `HZ_VERBOSE_NOTICES=1` or `HZ_DEBUG=1` is set.
- Windows runtime paths normalize `detectShell` (`pwsh.exe` / `powershell.exe`), UTF-8 glyph rendering, and path shortening cleanly.
