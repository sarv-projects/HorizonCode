# Tool Registry & Execution

## Registration & Pre-Guard Repair

- All **46** statically registered built-in tools are registered in `app/src/tools/index.ts` and validated against schemas in `app/tests/fixtures/tool-schemas.json`.
- Before any tool call reaches Guard G1, `repairToolInput` (`app/src/core/tool-input-repair.ts`) normalizes known aliases and schema-compatible types so the kernel authorizes and digests the exact canonical arguments that execute.

## Permission Classification & Defect Tunneling

- Read-only tools (`read`, `grep`, `glob`, `repo_map`, `code_navigate`, `ast_search`, `git_status`, `git_diff`, `git_log`, `git_blame`, etc.) are classified in `READ_ONLY_TOOLS` (`app/src/core/permission-mode.ts`) and execute freely in `PLAN` mode.
- User declines propagate cleanly through `PermissionDeclinedError` and `tunnelDecline` (`app/src/core/guards/defect-tunnel.ts`) without being rewritten into generic tool crashes.

## Code Mode, Background Triggers, PTY & Network Tools (Tracks D–E)

- **`code_mode` & `code_mode_vm`**: Executes short JavaScript/TypeScript snippets (`Bun.Transpiler` TS erasure) inside an isolated Bun subprocess or VM sandbox. Under `HZ_CODEMODE_EFFECT_HOST=1` (default when EffectHost is active), `code_mode` spawns are admitted through the kernel boundary rather than ambient Bun execution.
- **`shell_bg` `wake_on` & `ExecutionClaimStore`**: `shell_bg` supports declarative `wake_on` triggers (pattern/exit wakeups) instead of busy polling, coordinated with `ExecutionClaimStore` to track active background/tool claims cleanly across turns.
- **`shell_session` & `hz-pty-daemon.exe`**: Interactive PTY sessions use native POSIX PTY on Unix and `hz-pty-daemon.exe` on Windows (probe-gated where ConPTY output is verified).
- **`web_fetch` SSRF Pinning & HTML-to-Markdown**: `checkDnsNotPrivatePinned` and `pinnedHttpsFetch` (`app/src/tools/web-fetch.ts`) resolve DNS, reject private/loopback/link-local addresses, bind the validated public IP directly to `node:http` / `node:https` via custom `lookup` with TLS SNI `servername`, and convert HTML responses into clean Markdown by default.
