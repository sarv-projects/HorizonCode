# Tool Registry & Execution

## Registration & Pre-Guard Repair

- All **46** statically registered built-in tools (45 model-visible plus the hidden `todo_write` compatibility alias) are registered in `app/src/tools/index.ts` and validated against schemas in `app/tests/fixtures/tool-schemas.json`.
- Before any tool call reaches Guard G1, `repairToolInput` (`app/src/core/tool-input-repair.ts`) normalizes known aliases and schema-compatible types so the kernel authorizes and digests the exact canonical arguments that execute.

## Permission Classification & Defect Tunneling

- Read-only tools (`read`, `grep`, `glob`, `repo_map`, `code_navigate`, `ast_search`, `git_status`, `git_diff`, `git_log`, `git_blame`, etc.) are classified in `READ_ONLY_TOOLS` (`app/src/core/permission-mode.ts`) and execute freely in `PLAN` mode.
- User declines propagate cleanly through `PermissionDeclinedError` and `tunnelDecline` (`app/src/core/guards/defect-tunnel.ts`) without being rewritten into generic tool crashes.

## Code Mode, Background Triggers, PTY & Network Tools

- **`code_mode` & `code_mode_vm`**: Executes short JavaScript/TypeScript snippets (`Bun.Transpiler` TS erasure) inside an isolated Bun subprocess or VM sandbox. Under `HZ_CODEMODE_EFFECT_HOST=1` (default when EffectHost is active), `code_mode` spawns are admitted through the kernel boundary rather than ambient Bun execution.
- **`shell_bg` `wake_on` & `ExecutionClaimStore`**: `shell_bg` supports declarative `wake_on` triggers (pattern/exit wakeups) instead of busy polling, coordinated with `ExecutionClaimStore` to track active background/tool claims cleanly across turns.
- **`shell_session` & `hz-pty-daemon.exe`**: Interactive PTY sessions (`start`, `write`, `resize`, `reattach`, `close`) use native POSIX PTY on Unix and `hz-pty-daemon.exe` on Windows (probe-gated where ConPTY output is verified), with `mode: "reattach"` (`afterOffset`) wired through `app/src/core/pty-daemon-client.ts`.
- **`web_fetch` SSRF Pinning & HTML-to-Markdown**: `checkDnsNotPrivatePinned` and `pinnedHttpsFetch` (`app/src/tools/web-fetch.ts`) resolve DNS, reject private/loopback/link-local addresses, bind the validated public IP directly to `node:http` / `node:https` via custom `lookup` with TLS SNI `servername`, and convert HTML responses into clean Markdown by default.

## Shell Safety, Windows Parity & MCP Quarantine

- **Critical-Bash Escalation & Safe Git**: `bash-hardening.ts` escalates destructive shell patterns before execution, and `safe-git.ts` enforces non-interactive, hook-safe Git env/argument defaults across all Git helpers.
- **`glob` `root_guard`, Windows Separators & Async `ignore.ts`**: `tools/glob.ts` applies `SHALLOW_DEPTH` capping on broad OS/home roots (`isBroadRoot`), normalizes Windows `\` separators to POSIX `/`, and matches `broadRoot` / `excludeGlob` filtering across both the Rust fast path and JS fallback. `tools/ignore.ts` awaits and catches asynchronous Bun `FileSink` `EOF`/`EPIPE` rejections when `git check-ignore --stdin` exits before draining large path lists.
- **Repeat-Read Guard, MCP Quarantine & File Safety**: `read-repeat-guard.ts` prevents redundant read loops, MCP schema validation isolates invalid/hostile MCP tool schemas without crashing tool discovery, `fs-rename-retry.ts` retries transient Windows AV/indexer `EACCES`/`EBUSY`/`EPERM` file locks, and `.ipynb` notebook reading/editing uses a dedicated codec with streaming output elision.

## Execution Guards & Discovery
- **Edit Entropy Circuit Breaker (`edit.ts`, `circuit-breakers.ts`)**: Behind `HZ_EXPERIMENTAL_CIRCUITS=1`, `diffEntropyGuard` refuses edits rewriting `> 40%` of a file unless `explicitRefactor: true` is passed.
- **Deferred Tool Discovery (`tool-search.ts`)**: Field-weighted scoring (`exact name > prefix > name tokens > keywords > description`) with configurable `maxResults` (`1–50`).
- **Streaming Execution & Strict Pairing**: `HZ_STREAMING_TOOL_EXEC` (ON by default; `0` disables) enables `StreamingToolExecutor` shared/exclusive barriers and in-stream read prefetch in `loop.ts`; `HZ_STRICT_TOOL_PAIRING=1` enforces strict tool-call/result pairing in `session.ts` and `eval-executor.ts`.
