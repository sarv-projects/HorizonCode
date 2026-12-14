# Windows Confinement Design — closing the `hz-sandbox-exec` win32 residuals (DESIGNED, not built)

> Status: **DESIGN ONLY** (ruling **1307**, 2026-12-13). No code ships with
> this document. Current state is cited from the tree (`kernel/src/bin/hz_sandbox_exec/win_impl.rs:1`);
> proposals are marked as such. Shell-net egress must **never** be claimed
> `enforced` on the basis of anything here until the Phase-3 canary (below)
> passes — the house honesty rule applies unchanged.

## 1. Current state (verified in tree)

`hz-sandbox-exec` on Windows already implements (adapted from Codex's
`windows-sandbox-rs`, per its own header):

- **Job Object**: `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`,
  `JOB_OBJECT_LIMIT_ACTIVE_PROCESS=32`, UI limits (clipboard write,
  desktop switch, global hooks, display settings, exit-windows).
- **Restricted token + Low integrity**: `CreateRestrictedToken` with
  `DISABLE_MAX_PRIVILEGE | LUA_TOKEN`, `S-1-16-4096` Low-IL SID.
- **Loopback proxy confinement**: optional `--proxy-port` /
  `HZ_SANDBOX_PROXY_PORT` (child traffic funnels to the egress proxy).

Its header names the explicit residuals, reported via `--probe.unforced`:

- Full **AppContainer capability SIDs** — not implemented.
- **Workspace DACL / deny-read ACLs** — not implemented.
- **Kernel network-namespace isolation** — not implemented (no win32
  equivalent; see Phase 3).

Linux parity target: Landlock FS rulesets + TCP deny on ABI ≥ 4
(`unix_impl.rs`), reported through the same `sandbox.report` ladder
(`filesystem`/`network` dimensions, `enforced` only when a canary proves
it — `kernel/src/sandbox.rs`). macOS/other-Unix remains an honest exit-2
refusal (`main.rs:17`); this design does not change that.

## 2. What "done" means per dimension

| Dimension | Linux today | Windows target |
|---|---|---|
| Filesystem | Landlock path-beneath ruleset, `enforced` via canary | Workspace-scoped access via capability SID + DACL denies; `enforced` only after canary (write-outside must fail) |
| Network | Landlock TCP deny (ABI≥4) or proxy funnel | Proxy funnel (today) → WFP rules via elevated helper (Phase 3) |
| Resources | rlimits | Job Object limits (today) + memory/cpu caps tuning |
| UI/clipboard | n/a | Job Object UI limits (today) |

## 3. Phased plan

### Phase 1 — Workspace capability SID + DACL deny-read (no AppContainer)

- Mint a per-workspace capability SID at first confined spawn
  (`state-dir/win-sandbox/<workspace-digest>.sid`, persisted).
- Restricted token gains the SID as a capability (`TokenCapabilities`
  via `CreateRestrictedToken` restricting-SID list).
- Before spawn, kernel applies **deny-read/deny-write ACEs** for the
  capability SID on sensitive roots *outside* the workspace that today
  are reachable (user profile subtrees: `~/.ssh`, browser profile dirs,
  `%APPDATA%` credential stores) — deny ACEs for a SID the child carries
  are evaluated before allow ACEs, which is what makes this confinement
  rather than advisory.
- Allow ACEs for the workspace root itself (read or read-write per
  `FsMode`, mirroring Landlock `ACCESS_RO`/`ACCESS_RW`).
- ACL mutation is itself a kernel OwnerLog effect kind
  (`sandbox.acl.apply` proposal): recorded, receipted, and reversible
  (ACE removal on workspace deregistration). ACL writes are the risky
  part of this phase — a bug can lock the owner out of their own files,
  so every ACE carries a marker and removal is tested first.
- Canary (gate for `enforced`): child writes outside workspace → access
  denied; child reads a deny-ACE'd sentinel file → access denied;
  child writes inside workspace (rw mode) → succeeds.
- **Probe finding (ruling 1327, this host):** passing a capability SID
  (`S-1-15-3-…`) through `CreateRestrictedToken`'s restrict array returns
  `ERROR_INVALID_PARAMETER` (87) under every flag/attribute combination
  tried (`DISABLE_MAX_PRIVILEGE` ± `LUA_TOKEN`, `SE_GROUP_ENABLED` ± 0).
  `--capability-sid` plumbing exists and fails closed; `--probe` reports
  `capabilitySidCapable:false` honestly. The remaining route is
  `SetTokenInformation(TokenCapabilities)` (hashed SID array) or an
  AppContainer token — that is the real Phase-1 entry work, not yet done.
- **Probe finding #2 (ruling 1328):** `CreateAppContainerProfile`
  (userenv.dll) **works** on this host — registering a synthetic
  capability SID returned `S_OK` and a registered SID, and
  `DeleteAppContainerProfile` cleaned up. But `CreateRestrictedToken`
  with that *registered* SID in the restrict array still returns 87.
  Conclusion: registration is necessary-but-not-sufficient; capabilities
  must be applied via `SetTokenInformation(TokenCapabilities)` with
  correctly hashed `SID_AND_ATTRIBUTES_HASH` entries (hash algorithm is
  the open research item), or via a full AppContainer token. Profile
  registration itself is proven available for the Phase-2 spike.
- **Probe finding #3 (ruling 1329):** `SetTokenInformation` class 29
  (TokenCapabilities) returns `ERROR_BAD_LENGTH` (24) for every layout
  (count-first inline, pointer+count) and length (16/24/32/40/48) and
  hash candidate (first-8-bytes, xor, zero) probed on this host; classes
  26/27 also length-reject, 28/30+ invalid-parameter. The exact expected
  buffer shape remains unresolved — likely a different
  `TOKEN_CAPABILITIES` layout than either candidate. This is now a
  documented research blocker, not a code path: `--capability-sid`
  plumbing stays fail-closed and `--probe` keeps reporting
  `capabilitySidCapable:false` until a probe succeeds.
- **Probe finding #4 (ruling 1330):** `GetTokenInformation(class 29)`
  reports a required length of just 4 bytes for an empty capability set
  (class 28 reports 44 with marshaled SID bytes — a different shape).
  SET attempts with packed-20 (`count@0, entry@4`) and aligned-24
  (`count@0, entry@8`) buffers still return `ERROR_BAD_LENGTH`.
  Hypotheses exhausted for now: wrong class semantics on this build,
  an additional header field, or hash validation surfacing as BAD_LENGTH.
  Next attempt should start from a known-good reference implementation
  (e.g. Chromium sandbox's capability code) rather than blind layout
  guessing.
- **Probe finding #5 (ruling 1338): RESOLVED via Codex reference.**
  `windows-sandbox-rs/src/token.rs` `create_token_with_caps_from` uses
  restrict entries `[capability, logon, everyone]` (attributes 0),
  flags `DISABLE_MAX_PRIVILEGE|LUA_TOKEN|WRITE_RESTRICTED`, logon SID
  from the TokenGroups scan (TokenLinkedToken fallback), Everyone via
  `CreateWellKnownSid(WinWorldSid)`, then re-enables
  `SeChangeNotifyPrivilege`. Our 1327 probe shape (single entry,
  `SE_GROUP_ENABLED`, no `WRITE_RESTRICTED`) was the defect, not the
  host. Codex mints domain-shaped `S-1-5-21-a-b-c-d` capability SIDs;
  `S-1-15-3-…` AppContainer SIDs still refuse in the restrict array
  (full AppContainer token territory). `--probe` now reports
  `capabilitySidCapable:true`. Kernel-side mint+persist shipped in
  ruling 1340 (`HZ_WIN_CAPABILITY_SID=1` opt-in; persisted beside
  shell-session stamps). Remaining Phase-1 work: the Phase-1b DACL
  deny ACEs keyed by that SID, then flipping the opt-in default.
- **Probe finding #6 (ruling 1341): Phase-1b DACL shipped, with an
  upstream-confirmed limit.** `hz-sandbox-exec` applies deny/allow
  ACEs for the capability SID (`--deny-acl-path` / `--allow-acl-path`,
  repeatable) and revokes deny ACEs (`--revoke-acl-path`, DACL
  rebuild). `--probe` reports `denyAclCapable:true`. **Limit:**
  `WRITE_RESTRICTED` tokens consult restricting SIDs only for writes
  (Codex `lib.rs`: "cannot make capability-SID deny-read ACLs
  authoritative" in this backend), so deny ACEs are authoritative
  for writes, not reads — read protection needs the elevated/AppContainer
  backend (Phase 2/3 territory). Inheritance propagation to
  pre-existing children is likewise not done; ACEs target the named
  object (kernel passes the workspace root for allow and existing
  sensitive files for deny). Canary: allow-ACE write lands,
  deny-ACE write blocked, revoke restores (`sandbox_exec.rs`).

### Phase 2 — AppContainer evaluation spike

- Spike only: `CreateAppContainerProfile` per workspace SID with
  `SECURITY_CAPABILITY_INTERNET_CLIENT` withheld, FS virtualization
  implications measured (profile redirection breaks tooling that
  resolves absolute profile paths — the exact failure class Landlock
  avoids by path-beneath semantics).
- Decision gate: adopt only if the spike shows the harness's own
  children (bun/node/git) run unmodified under AppContainer with the
  proxy funnel; otherwise Phase 1 remains the ceiling and the spike
  result is recorded as a ruling. **Do not assume AppContainer is the
  answer** — its virtualization is the known compatibility hazard.

### Phase 3 — Network enforcement via WFP helper

- Optional elevated helper (`hz-wfp-helper`, installed separately,
  never silently): WFP callout/filter rules keyed by the workspace
  capability SID — outbound TCP allowed only to the loopback egress
  proxy port when network is denied; deny-all otherwise.
- Canary (gate for any network `enforced` claim): direct
  `connect()` from child to a routable address fails; loopback proxy
  path succeeds; rules removed cleanly on uninstall.
- Until the canary passes on a real host, `sandbox.report` keeps
  reporting the network dimension as **not enforced** on Windows —
  identical honesty to today's `--probe.unforced` residuals.

## 4. Reporting

`sandbox.report` gains a `win32` backend value only when Phases 1/3
canaries pass; dimensions report partial guarantees honestly
(`best_effort` vs `enforced` per dimension, same vocabulary as the
Landlock ladder). Doctor/posture surfaces must name the remaining
unforced residuals exactly as `--probe.unforced` does today.

## 5. Non-goals

- No silent elevation, no driver install, no firewall-profile edits
  without the explicit Phase-3 helper.
- No AppContainer-by-default (Phase 2 is a gated spike, not a migration).
- macOS remains refused; this design is Windows-only because the
  residual is Windows-only.
