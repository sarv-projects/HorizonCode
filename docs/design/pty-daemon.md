# PTY Daemon Design — restart-surviving `shell_session` (DESIGNED, not built)

> Status: **DESIGN ONLY** (ruling **1307**, 2026-12-13). No code ships with
> this document. Current state is cited from the tree; proposals are marked
> as such. Goal remains **NOT COMPLETE**; nothing here claims PTY daemon
> support exists today.

## 1. Problem today

`shell_session.start|write|resize|close` run **inside the kernel process**
under `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` (rulings 1116/1118–1120/1122/1128):

- Backends, in preference order (`kernel/src/effect_host.rs:7325`):
  native `posix_openpt` PTY (1119, unix only), util-linux `script` (1118),
  else piped `bash -lc` (1116). **Windows is always piped** — there is no
  ConPTY OwnerLog path (1210/1212), so `resize` refuses there
  (`shell_session.resize requires native posix_openpt backend`, 1122).
- `TIOCSWINSZ` resize applies only to the `posix_openpt` backend
  (`effect_host.rs:7565`).
- The TS tool-path surface stamps registry evidence (1142–1146) but the
  child process and PTY master live and die with the kernel process. A
  kernel restart (crash, upgrade, `HZ_SUPERVISOR_LEASE` rotation) orphans
  every interactive session; there is no reattach.

## 2. Proposal: `hz-pty-daemon`

A small standalone binary (`kernel/src/bin/hz_pty_daemon/`, mirroring
`hz_sandbox_exec`) that owns PTY masters and their children. The kernel
proxies `shell_session.*` effects to it; the daemon is the only process
holding PTY fds, so it can outlive kernel restarts.

### 2.1 Ownership and lifecycle

- Spawned by the kernel through the existing owned-spawn/supervisor path
  on first `shell_session.start` of a boot; reference-counted by live
  sessions. Exits when the last session closes **and** a grace window
  (default 60 s) passes with no attach — restart survival comes from the
  window covering kernel restart + reattach, not from immortality.
- Daemon identity is recorded in `<state-dir>/pty-daemon.json`
  (pid, start-token, socket path, boot id) so a restarted kernel reattaches
  instead of spawning a second daemon. PID-reuse guard: start-token is a
  random per-boot value echoed by the daemon on every RPC `hello`.

### 2.2 IPC

- Transport: Unix domain socket (unix) / named pipe `\\.\pipe\hz-pty-<id>`
  (windows), both under the kernel state dir, owner-only ACLs/mode 0600.
- Framing: length-prefixed JSON, same discipline as the kernel protocol.
  Methods: `hello`, `session.create`, `session.write`, `session.resize`,
  `session.read` (offset cursor), `session.close`, `session.list`,
  `daemon.ping`.
- Auth: per-boot secret file `<state-dir>/pty-daemon.secret` (0600),
  mirroring the kernel control-secret pattern (`readKernelControlSecret`
  in `kernel-client.ts`). Every connection presents it; mismatch = close.
  The daemon is **same-user only** — it is a durability boundary, not a
  privilege boundary (stated non-claim).

### 2.3 Session persistence and replay

- `<state-dir>/pty-sessions/<sessionId>.json`:
  `{ id, workspaceRoot, pid, startToken, backend, cols, rows, startedAtMs, ringPath, headOffset }`
  written atomically (tmp+rename) on create/resize/close.
- Output ring: `<state-dir>/pty-sessions/<sessionId>.log`, append-only,
  written by the daemon as bytes arrive. `session.read(afterOffset)`
  returns bytes past the cursor; kernel/TS keep cursors so a restart
  replays missed output instead of losing it. Ring is capped
  (default 16 MiB/session, truncation recorded in the session record —
  never silently dropped without a `truncated: true` stamp).
- Child-death: daemon stamps `exitedAtMs` + exit code into the record;
  reattach to a dead session returns the tail + exit stamp, not an error.

### 2.4 Kernel integration (phased)

| Phase | Scope | Gate |
|---|---|---|
| P1 | Daemon unix binary: `posix_openpt` create/write/read/resize/close over IPC; kernel `shell_session.*` proxy behind EXTENDED; session records + ring | Integration: kill kernel mid-session, restart, reattach, `resize` still applies |
| P2 | `script` and piped fallbacks move into the daemon unchanged (backend field preserved, honesty stamps kept) | Backend parity tests from 1118/1119 re-run against daemon |
| P3 | Windows ConPTY backend (`CreatePseudoConsole` + `ResizePseudoConsole`) in the daemon; `resize` un-refuses on win32 | win32 integration: resize changes child-reported winsize |

**P3 outcome (ruling 1343):** canonical wezterm shape implemented
(attribute-list pseudoconsole, `STARTF_USESTDHANDLES` +
`INVALID_HANDLE_VALUE` std handles — the missing piece behind the
1324 probe failure). Adoption is gated by a startup self-probe
(marker echo roundtrip): on this host (Windows build 26300) conhost
attaches children but delivers no pseudoconsole output (nine repro
variants), so the daemon honestly stays on the piped backend there;
healthy hosts get `conpty` + working resize automatically. The
winsize-change gate above remains open for a probe-passing host.
| P4 | TS `shell_session` tool surfaces daemon reattach (stamps gain `daemon`, `reattached: true`) | Tool-path tests 1142–1146 extended |

Until P1 ships, `shell_session` keeps today's in-kernel behavior and
honesty stamps byte-for-byte.

## 3. Non-goals and non-claims

- Not multi-user, not a login service, not a confinement boundary: a
  same-user attacker who can read the state dir owns the sessions either
  way. The secret guards against *other local processes of other users*
  and accidental cross-talk, nothing more.
- No scrollback semantics beyond the byte ring (no terminal emulation).
- Daemon crash still loses live PTYs (children get SIGHUP); records +
  ring tail remain for forensics. Restart survival covers **kernel**
  restart, not daemon restart — stated plainly so nobody over-claims.

## 4. Open decisions for the owner

1. Grace window default (60 s proposed) vs keep-alive-forever while any
   session record is `open`.
2. Ring cap default (16 MiB) and whether truncation should refuse new
   output (fail-closed) instead of dropping oldest bytes.
3. Should `session.read` replay be exposed to the model-facing
   `shell_session.read`-style tool, or stay kernel/TS-internal evidence?
