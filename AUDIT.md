# AUDIT — re-audit of the HorizonCode specification set

## Remediation addendum (2026-12-16)

All 8 security and architecture findings from the post-Wave-5 audit have been implemented and verified locally (`bunx tsc --noEmit -p .`: 0 errors; targeted TS security/OwnerLog suites: 27/27 pass; `cargo test --locked -- eventlog receipt_issuer`: clean compile and unit passes). Status remains **pre-release / NOT RELEASED** pending full release-gate sign-off (root `LICENSE` adopted: Apache-2.0).

### Closed findings (2026-12-16)

1. **`SessionStore` SQLite kernel OwnerLog (P0 release blocker)** — `app/src/core/session.ts`, `app/src/core/index.ts`, `app/tests/core/session-store-kernel-route.test.ts`: Routed `createSession`, `forkSession`, `touchSession`, `appendMessage`, `deleteSession`, `repairDanglingToolCalls`, and `truncateMessages` through the kernel `sqlite.exec` primitive (`OwnerLog`) with preimage-digest pinning, file-locked chunked batches (`<= 128` statements), and an in-memory read-through overlay (`sessionStoreMutationIsOwnerLog()` now returns `true` when a trusted kernel route is active under EffectHost, eliminating ambient Bun SQLite writes).
2. **Sandbox helper post-canary substitution (High)** — `app/src/core/sandbox-spawn.ts`, `app/src/core/owned-spawn.ts`: `probeSandboxExec` captures the helper's SHA-256 digest (`binarySha256`) during canary verification, and `owned-spawn.ts` re-verifies `verifySandboxHelperDigest` immediately before `wrapArgvForSandbox`.
3. **Event-chain verification treating inaccessible evidence as empty (Medium–High)** — `kernel/src/eventlog.rs`: `read_lines` and `read_head` now match `ErrorKind::NotFound` explicitly and fail closed on permission or I/O errors instead of falling back on `.exists()`.
4. **Kernel trust asserted without verified digest in `auto` mode (Medium)** — `app/src/core/kernel-client.ts`, `app/tests/core/kernel-pin.test.ts`: `KernelClient.start()` now refuses to assert `"trusted"` mode when `pin.status === "unverified"` under `HZ_KERNEL_PIN=auto`, staying `"untrusted"` unless pinned (`HZ_KERNEL_SHA256` / `kernel/kernel.sha256` / `kernel/kernel.sha256.win32`) or explicitly opted out via `HZ_KERNEL_PIN=off`.
5. **Event-stream name collisions (Medium)** — `kernel/src/eventlog.rs`, `app/src/core/kernel-receipts.ts`, `app/src/core/session-kernel-reconcile.ts`: Switched stream-name sanitization to injective percent-encoding (`%`, `:`, `/`, `\`, reserved/control bytes; rejecting `..`) so distinct stream names never share a physical audit file.
6. **Receipt issuer key concurrent initialization race (Medium)** — `kernel/src/receipt_issuer.rs`: `load_or_create` now falls back to `read_key_file(&path)` when `permm::write_new` loses a concurrent creation race and `path.is_file()` already exists.
7. **Web-fetch DNS validation not bound to connection (Medium)** — `app/src/tools/web-fetch.ts`: `checkDnsNotPrivatePinned` + `pinnedHttpsFetch` bind the validated public IP directly to `node:http` / `node:https` via custom `lookup` with TLS SNI `servername`, preventing DNS-rebinding SSRF.
8. **Windows sandbox helper discovery & canary integration (Medium)** — `app/src/core/kernel-client.ts`, `app/src/core/sandbox-spawn.ts`, `app/tests/core/sandbox-spawn-windows.test.ts`: Added `.exe` suffix resolution on `win32` and enabled live Windows canary probing (`hz-sandbox-exec.exe -- cmd.exe /C exit 0` with required Windows environment variables).

## Remediation addendum (2026-12-08)

Commit: `a6863d6` (Phases 0–2 P0/P1 audit remediation, refreshed release kernel seals, and Phase 2B superset loop engines). Status remains **pre-release / NOT RELEASED** pending full gate sign-off.

### Closed P0/P1 findings in `a6863d6`

- **Kernel read & confinement hardening**: `fs.glob` / `grep` / `repo.map` gating in kernel; Linux seccomp tightened (`clone3`, `AF_VSOCK`, `io_uring`) plus `PR_SET_DUMPABLE=0`; Win32 `hz-sandbox-exec` (`win_impl.rs`) hardened with Restricted Token + Low IL + `CREATE_SUSPENDED` Job Object assignment before child execution; `permm.rs` DACL cache added.
- **Cryptography & receipt integrity**: `receipt_issuer` switched to `SystemRandom`; receipt interior checkpoint hashing added.
- **Tool, MCP & runtime boundary fixes**: MCP Guard bypass closed; `apply_patch` / `ast_edit` evidence tracking wired; hardening across `daemon-server`, `web-viewer`, `learn-kb`, `sandbox-fd-verify`, `veth`, `dap`, and `trust`.
- **TUI & packaging**: `studio-tui` `RuntimeEvent` / `ApprovalUi` / DEC Mode 2026 synchronized output fixes; `ops/install.ps1` remediated and standalone Windows CLI (`dist/hzcode.exe`) compiled with `--no-compile-autoload-dotenv`.
- **Phase 2B runtime engines**: 4 new modules wired under `app/src/` (**590** TS files total, **48** RS files under `kernel/src/`, **761** test files under `app/tests/`, including `loop-phase2-wiring.test.ts`): `PromptCacheForensics`, dual-path `microCompact` + 3-failure `AutoCompactCircuitBreaker`, provider-anchored `output-budget-fit`, and `StreamingToolExecutor` with Bash-only sibling abort.

### Refreshed release seals & verification (2026-12-08)

- **Linux kernel** (`kernel/kernel.sha256`, `app/kernel.sha256`): `43204892b9ce91ace76e738575993fb009bcdeb1d4a49e19253db34e74bc21ff` (`hz-kernel` `3,079,792` B; `hz-sandbox-exec` `596,408` B).
- **Windows kernel** (`kernel/kernel.sha256.win32`): `b469b9f6e6da5189ca207865576e0e0bb380402780fe86480c1f6a48e6cc606a` (`hz-kernel.exe` `3,153,920` B; `hz-sandbox-exec.exe` `188,928` B).
- **Standalone Windows CLI** (`dist/hzcode.exe`, `--no-compile-autoload-dotenv`): `280848a7a2b44042e35fe7e32deb1b241fd1daedaab2885e063c8f66eeb2fb43`.
- **Verified checks**: `hz-kernel --selftest` (WSL2 Linux) `SELFTEST OK (40 checks)`; `hz-kernel.exe --selftest` (Windows) `SELFTEST OK (40 checks, 1 skipped)`; `bun --no-env-file run typecheck` (`app/`) 0 errors; WSL2 Linux/POSIX suites 57/57 pass; `HZ_EFFECT_HOST_KERNEL=1` spine + Phase 2B wiring 42/42 pass; Phase 2B wiring + regression 50/50 pass.

### Open items (honest status)

- Root `LICENSE` adopted under Apache-2.0 (`LICENSE` + `NOTICE` present at repo root).
- Shell-net egress is **not** claimed `enforced` (routed egress / MITM product E2E remains open).
- Remaining `effect_owner.rs` incremental verification / high-mutation scaling work and full release gate qualification remain open.

## Desktop release audit (2026-12-05)

Baseline: `c9635d71b891e62b70a4e5035dc29e201bf36c9a`, Windows Desktop checkout. This entry records the verified first pass. Full source coverage and release qualification remain open.

| Release check | Result |
| --- | --- |
| TypeScript typecheck | `bun --no-env-file run typecheck` exited 0. |
| Interactive Windows TUI | A mock prompt returned text, `/help` rendered, `/status` reported advisory egress, `/context` showed 1 of 80 messages in view, and `/exit` exited 0. A `log.append` RPC timed out after 5 seconds during the turn. Whether the append ultimately committed is undetermined. |
| Windows TUI completion fixture | The suite exited 1 with 601 passes, 9 skips, 31 failures and 2 errors across 98 files. It encountered ENOENT at `app/tests/tui/completion.test.ts:15` when creating an escape-character filename. A separate test could not spawn `sh`. |
| Windows headless | Multiple piped-input smoke tests exceeded the 20 s harness limit. A direct PowerShell pipe with `hello` in a fresh workspace returned the mock reply and exited 0 in 49,700 ms. Kernel startup reported a separate 5,000 ms `ping` timeout and switched to read-only fallback. The Rust suite was still active during this direct smoke, so contention and phase timings remain open. |
| Daemon HTTP auth | Loopback smoke observed public health 200, anonymous config 401, Bearer config 200, and query-token config 200. The credential was captured in memory for this check. |
| Windows Rust tests | The still-running suite emitted a failure for `guard::wave6_guard_tests::non_human_mint_rate_limit_caps_flood_while_human_verified_exempt` (`kernel/src/guard.rs:3088`). A fresh poll returned no output and the live Cargo/kernel test parent-child process pair was present. An exact-filter rerun of the existing Windows debug test binary reached the one-test harness start and exceeded an 8-second observation limit. Full failure details and terminal totals remain pending. |
| Windows shell launch | `kernel/src/bin/hz_sandbox_exec/win_impl.rs:343–355` starts the child before assigning it to the Job Object. Require containment before the child can execute. |
| Session persistence | `app/src/core/session.ts:647–663` issues separate message, session metadata and search writes. Define atomicity and retry behavior. |
| Long-session scaling | `app/src/core/loop.ts:4913–4935` loads full history ahead of token fitting. Measure rows, heap, and latency per step and bound reconstruction. |


### Tool boundary follow-up

- Registration in `app/src/tools/index.ts:52` does not imply permission or routability. `executeTool` runs posture preflight at `app/src/core/loop.ts:3271–3311`, attempts eligible kernel mutation routing at `3694–3749`, and checks refusals again at `3757–3830` before local dispatch.
- The ambient HTTP finding for `web_fetch` is conditional on reaching its handler. `app/src/core/effect-host-posture.ts:231–249,289–310,363–384` puts it outside both strict local and kernel mutation sets, so active require/default/opt-in posture rejects it. The earlier Windows smoke exercised no web tool.
- `app/src/core/mcp/index.ts:349–417` checks ambient spawn refusal before constructing a client. When refused it can try the separate EXTENDED kernel list-and-register path at `241–340`. In the ambient path, spawn admission runs before client connection. Discovery and actual invocation require separate release checks.

### Kernel event append durability

`log.append` rejects application writes to owner streams before calling the event store (`kernel/src/protocol.rs:389–401`). `EventLog::append` validates the head under a per-stream lock, appends and syncs the JSONL, then writes and renames the head (`kernel/src/eventlog.rs:252–289,474–481,1133–1157`). These are separate operations. A head write error or process interruption after JSONL sync can leave a durable extra record with the previous head. The head writer uses `permm::write_new`, which flushes but does not explicitly sync the head file (`kernel/src/permm.rs:111–125`). The client can also time out while the server is still handling an append. Treat these as distinct failure modes until stage timings or failpoint tests associate one with the Windows smoke.

Release gate: inject interruption or an error between the append and head update, restart, and verify explicit recovery behavior. Measure lock wait, append, sync, head replacement and reply latency. Make event-ID retries idempotent and provide a read-back status for interrupted acknowledgements.

### Configuration and credential boundary

- The tracked shell, PowerShell, and cmd launchers pass `--no-env-file` (`bin/hzcode:20`, `bin/hzcode.ps1:14`, `bin/hzcode.cmd:13`). The build recipes compile `app/src/cli.ts` separately. The packaged executable completed the disposable-workspace offline mock cases documented below. Installed trusted dispatch and tool effects remain open.
- `main.ts:1962` loads the protected user env file using the launch working directory for workspace exclusion. `config.ts:520–569` checks regular-file status, canonical path, Unix mode/owner or Windows ACL before reopening the pathname. The pathname reopen is a check/use boundary. For release, verify the opened handle against the checked object and run the exclusion against the resolved workspace as well as the launch directory. No substitution was demonstrated.
- `createRuntime` augments provider and MCP settings after initial config load (`app/src/core/index.ts:2250`). Workspace providers are merged only after their trust check (`config.ts:1717–1738`, `trust.ts:535`). The merge can rebuild the active provider's endpoint and credentials. Treat approval of provider configuration as approval of the destination to which a credential and prompt can be sent.
- Provider endpoint parsing accepts HTTP as well as HTTPS (`config.ts:998–1000,1332–1336`). The OpenAI-compatible sender attaches authorization and passes the configured endpoint to its retry transport (`providers/openai.ts:238–248`). Release should require HTTPS for credential-bearing remote requests and make any cleartext loopback development mode explicit. Runtime capture with synthetic credentials is still pending.

### Guard approval durability and throttling

- **High — in-memory and persisted one-use lease state can diverge.** `Guard::new` restores persisted leases (`kernel/src/guard.rs:312–320`). `take_matching_lease` removes the lease from memory, discards the persistence result, and can return the lease ID to the decision path (`686–696,1033–1057`). A failed persistence followed by restart before expiry can restore the stale approval at the Guard layer. This trace does not establish whether a later EffectHost check independently blocks execution. Minting has the reverse visibility issue for both leases and grants. Each pushes the new approval, can evict an existing approval at capacity, and releases the table lock before propagating a snapshot failure (`guard.rs:875–896,937–956`). A failed request can leave a new approval visible and an existing approval evicted in memory. An in-process decision can observe the update before disk commit. Stage inserts and evictions together, serialize the commit, and expose only committed state to decision readers. Commit the approval transition durably before exposing it to callers or decisions. Test injected write failures, expiry, and restart through the normal decision and effect entry points.
- **Rate-limit test mixes policy timing with filesystem latency.** Production mints share a per-principal sliding window of 128 in 10 seconds. A verified principal is exempt. The failed test invokes full synchronous lease creation and snapshot persistence serially, up to 520 times (`guard.rs:82–83,854–895,961–995,3088–3126`). The loop can finish without saturating a window if individual operations are slow enough. The emitted failure line does not yet distinguish that hypothesis from an unexpected error. Add deterministic limiter tests with a controlled monotonic clock and separately measure persistence latency. RPC mint paths call parent-control authorization and principal verification before passing verification status to the Guard (`kernel/src/protocol.rs:476–506,515–539`).

### Kernel mutation replay and scaling

`effect.execute` routes a classified mutation through workspace binding and the owner state machine (`kernel/src/protocol.rs:711–766`). Under the owner lock, it reconstructs state, refuses unresolved effects and duplicate effect IDs, verifies receipt linkage and preimages, and asks Guard for fresh authorization before recording prepare and executing markers (`kernel/src/effect_owner.rs:1944–2017`). This provides replay resistance for a previously recorded effect ID. It does not establish deduplication of a semantically equivalent request supplied with a new ID after settlement. The separate Guard persistence finding remains relevant because owner admission consults live approval state.

**High scalability bottleneck.** Every admitted mutation re-verifies and reads the entire owner event stream, verifies the full receipt chain, and scans all verified receipts and owner events again for cross-linkage (`effect_owner.rs:272–281,390–405,1944–1962`; `receipts.rs:180–181,240–242`; `eventlog.rs:293–302,336–339`). These are under the serialized mutation path. Without compaction or a trusted incremental index, total historical verification work across N sustained mutations grows at least quadratically in N for a steadily growing chain. Exact wall-clock impact is unmeasured. Release should measure 100, 1,000 and 10,000 settled effects, and exercise the same check after restart and after deliberate fixture corruption. Preserve fail-closed full verification when an authenticated checkpoint or its verified suffix cannot be trusted.

### Filesystem path and object identity

- **High, source-confirmed check/use gap — local read.** `app/src/tools/read.ts:98–129` authorizes the canonical path, checks its resolution again after approval, stats the path to enforce regular-file type and size, then calls `readFile(resolved)` by name. No opened-handle identity or hard byte budget binds the final read to those checks. This affects a local tool in the strict posture allowlist (`app/src/core/effect-host-posture.ts:243–249`). Use a root-relative verified open, validate type and identity on the open handle, and read at most the configured byte budget from that handle. The concurrent replacement outcome has not been reproduced.
- **High, source-confirmed platform difference — kernel write.** `kernel/src/sandbox_atomic_write.rs:83–117` creates a sibling temp file, verifies containment, syncs bytes, then rechecks the destination and renames using path strings. On Windows the helper named `verify_fd_contained_in_sandbox` ignores the opened file and rechecks by pathname (`kernel/src/sandbox_path_verify.rs:96–104`). The delete and rename helpers similarly separate pathname checks from path-based effects (`sandbox_atomic_write.rs:122–163`). Model-side Guard and owner locking serialize cooperating requests but cannot establish identity against concurrent external filesystem changes. Use verified directory handles and handle-relative or equivalent platform-native operations. Refuse unsupported containment guarantees and qualify with benign isolated concurrent-change tests.
- App-side `writeAtomic` checks directory identity before rename and inspects identity and bytes afterward (`app/src/tools/atomic-write.ts:144–175`). These postchecks report a mismatch after the rename has already occurred. When surfaced as a failed tool result, the outcome must preserve that distinction so callers do not retry as if the write never ran.

### Packaging release gates

- **High — Windows loose installer omits the target of both launchers.** `ops/install.ps1:3–8` copies only the two launchers to the install prefix and prints success. `bin/hzcode.cmd:5,13` and `bin/hzcode.ps1:5,14` expect `app/src/main.ts` relative to the parent of the installed launcher directory. Bundle a supported executable and kernel/helper, bundle the referenced app tree with explicit integrity checks, or generate a source-linked launcher for a source-only install. A clean-prefix Windows smoke verified installer exit 0, two launchers, missing app entry, and installed cmd exit 1 with Bun Module not found. cmd also emitted a separate unexpected command diagnostic whose cause remains unverified. Gate on actual execution from an empty install prefix.
- Homebrew uses the mutable main-branch tarball without a checksum and builds only `hz-kernel` (`packaging/homebrew/hzcode.rb:4–16`). The formula checks version output only. Winget has no `Installers` entry (`packaging/winget/HorizonCode.hzcode.yaml:1–10`). Build from a versioned immutable source and signed, checksummed artifacts, verify the installed kernel pin and platform capabilities, and test the installed mock turn and read-only behavior on each advertised platform.
- `ops/install.sh:6–11` copies an existing executable or symlinks the checkout launcher. Qualification must exercise both installation branches, including compiled env handling and trusted kernel discovery. The tracked tree has `NOTICE` and `docs/LICENSE-STATUS.md` but no root license file. Distribution ownership and terms require the owner's decision.

### Provider stream and retry verification

- Targeted Bun run exited 0 with 44 passes across `retry`, `timeouts`, `sse`, `anthropic-truncated-tool` and `partial-json-replay`. It exercised transient and quota HTTP 429, bounded repeated 503, cancellation during backoff, header and idle timeout, total timeout despite progress, and the Anthropic cut-off tool event path. Separately verified CRLF split across stream chunks retained one multiline event.
- **Medium — complete SSE frames can exceed the parser limit.** The buffer is drained into events before the size check (`app/src/core/providers/sse.ts:68–79`). An in-memory smoke gave the parser a 16,777,217-character event payload. It yielded that complete frame, and rejected the same input without its delimiter. Enforce a limit on each frame before parsing or yielding, including the final partial frame; do not rely solely on residual buffer size. Also cap error response reads before constructing diagnostics; `retry.ts:297` and `openai.ts:327` currently use full response text reads.
- `app/src/core/loop.ts:345,5725–5744` bounds consecutive invalid tool-argument turns at three and emits corrective feedback. Truncated call handling has separate failure branches (`5186,5315`). This pass does not establish parity for every provider protocol, redirects, or combined long-horizon retry budgets.

### Session ownership and interrupted turns

- **High — separate owners in one process share a row and can invalidate each other.** `sameIdentity` compares process identity and host without comparing epoch. `acquireOwner` returns the existing epoch to any same-process acquisition (`app/src/core/session-owner.ts:230–236,307–343`). A disposable SQLite smoke with two independent stores acquired the same session twice in one process, confirmed identical epochs, and found that releasing the first lease deleted the row while the second still reported itself unreleased. Cross-process refusal while a row remains live is a separate branch. Runtime impact depends on which surfaces can open the same session twice in the same process. Issue per-runtime ownership tokens or share and reference-count one owned runtime with serialized turns. Bind transcript writes and repair to the current owner epoch. Test the public runtime lifecycle as well as the owner helpers.
- `claimSessionForRecovery` acquires ownership, repairs dangling tool-call transcript rows, and recovers interrupted admissions. The recovery path can skip transcript repair when `HZ_REEXECUTE_UNPAIRED_TOOL_TAIL` is enabled (`session-owner.ts:539–551`, `index.ts:2387–2390`). Exclude or qualify that opt-in in release and prove that crash recovery cannot repeat an effect whose outcome is uncertain.

### Cancellation and Windows process confinement

- **High — RPC timeout and operator cancellation do not acknowledge child termination.** TUI cancel calls runtime abort (`app/src/tui/interactive.ts:1769`, `app/src/core/index.ts:2187`). The kernel effect call passes params without an AbortSignal (`kernel-client.ts:1992–2008`); the call timer drops the pending request and rejects locally (`741–763`). The Rust protocol has no cancellation method in the inspected dispatcher, and shipped process execution has its own timeout, with shell default 120 seconds (`kernel/src/effect_host.rs:93–109`). Transport loss is reported as UNKNOWN and local replay is refused (`kernel-client.ts:1736–1741`). The inspected path provides no acknowledgement that an in-flight process has actually stopped when the user cancels. Add effect-ID cancellation and status with observed termination, using a control path that stays responsive while effect execution is waiting. Keep UNKNOWN when termination or settlement cannot be observed. Runtime process lifetime after interactive cancellation is still to be measured.
- The earlier Windows Job assignment race is in the standalone helper. The Rust EffectHost's direct Windows process runner already prepares a job-list startup attribute at `kernel/src/effect_host.rs:1803` and uses it with `CreateProcessW` at `1896`. Reuse this process-at-creation containment in the standalone wrapper, then verify commands that traverse the wrapper separately from direct effects.

### Stdio surfaces and ACP lifecycle

- `hzcode serve` and `hzcode acp` use stdio, separate from the HTTP/WebSocket daemon. `serve` advertises one attach and wires a worker-backed stdin reader into `createServer` (`app/src/main.ts:430–439`, `app/src/core/server.ts:376–383`). ACP validates the requested working directory against the configured workspace before creating the runtime (`main.ts:471–499,522–544`). Parent-side process and pipe ownership are the access boundary for both stdio commands reviewed here.
- **High — ACP cancellation is disconnected in the product bridge.** The agent supplies an AbortSignal to its prompt handler (`app/src/core/acp-agent.ts:456–475`), and cancel aborts that signal (`424–429`). The CLI handler omits the signal when destructuring the request and when sending to the runtime (`main.ts:522,547–554`). Also, the stdio read loop awaits each complete prompt before dispatching the next input, including cancellation (`main.ts:588,607–612`). Make cancel/control messages concurrently dispatchable while serializing mutating prompts per session, bridge the signal to runtime cancellation, and observe the underlying effect outcome. End-to-end editor cancellation is unverified.
- **Medium — ACP line cap applies after processing complete lines.** The bridge calls `processAcpLine` on every newline-terminated frame before enforcing the limit on the residual buffer (`main.ts:607–616`). Check complete frame size prior to JSON parsing, and stream-decode UTF-8 so split multibyte characters survive chunk boundaries (`598`).
- **Medium — ACP close does not close the CLI runtime.** The agent removes its own session in `app/src/core/acp-agent.ts:393–405`. The separate runtime map persists until eviction or shutdown (`main.ts:511–515,528–544`), and eviction starts an asynchronous close without awaiting it. Dispose the runtime as part of session close, await eviction before taking another owner lease, and gate concurrent independent workspaces against the kernel's host lease behavior.

### MCP transport and caller ownership

- **High if multiple runtimes share a process — tool registration is process-global and a pending authorization does not bind the eventual caller.** `app/src/core/mcp/registry.ts:132,187–220` keys the registry by tool name and clears an existing server ID before replacing entries. `executeMcpTool` retrieves an entry, awaits guard and any human approval, and re-reads the current entry for dispatch and PII policy at `354–424`. There is no equality or generation check across that wait. In-process runtime changes can therefore change the caller or its detokenization policy. Scope registry entries to runtime and session as appropriate, bind tool-call intent to a server configuration identity and caller generation, and require re-admission when that identity changes. Verify lifecycle isolation through actual multi-runtime entry points; impact is source-confirmed at the registry boundary and not reproduced at those surfaces.
- The workspace MCP manager registers either a kernel-listed client or a managed stdio client (`app/src/core/mcp/index.ts:329,349–417`). The stdio client uses `spawnOwned` and budgets queue wait and call time (`client.ts:430–453,477–515`); abort and timeout remove a pending request and reject locally (`693–722`), so they do not attest that the external tool stopped. The stateless HTTP client is defined and re-exported, but the inspected manager constructs the stdio client; end-to-end runtime use of stateless HTTP remains unverified. Test transport selection separately from standalone client helpers.


### Git read operations

The model-facing status/diff/log/blame tools ask Guard for a workspace read, then start Git with fixed argv through `spawnOwned` (`app/src/tools/git-read.ts:24–68,173–254`). The tool requests automatic read-only wrapping, records the spawn, caps retained output, and starts a 60-second timeout. The wrapper decision can return an unwrapped argv on optional paths (`app/src/core/owned-spawn.ts:133–205`), so tool classification alone is insufficient proof of OS confinement.

**High-priority release gap — Git configuration remains in the authority surface.** The tool disables fsmonitor, hooks, generic external diff and the ext protocol, removes Git config environment overrides and sets `GIT_CONFIG_NOSYSTEM=1` (`git-read.ts:37–65`, `helpers.ts:114–138`). Those controls leave repository and ordinary user config relevant, and the diff invocation includes `--no-ext-diff` but no explicit `--no-textconv` (`git-read.ts:194–200`). Treat Git as subprocess execution with an explicit configuration policy. Disable helper surfaces for read-only tools, verify status does not perform optional index writes, and validate mandatory wrapping or fail closed where required. Whether a specific Git helper executes in the shipped runtime has not been tested.



### Worktree pool lifecycle

**High — registry membership is used as a proxy for safe reuse.** `app/src/core/worktree-pool.ts:134–181` returns reuse for a matching path and a compatible or absent branch. It acquires no per-worktree owner lease and requires no clean or quiescent state. The CLI immediately reexecs in that directory (`app/src/main.ts:1230–1241`). The best-of-N helper can instead request guarded hard reset and clean before reuse by default (`app/src/core/best-of-n-worktree.ts:71–103`, `app/src/core/worktree.ts:39–42`); both creation and cleanup use the helper's guarded shell in danger-full-access mode. Cleanup protects reused slots by only removing slots marked added, but it does not independently verify current worktree ownership (`best-of-n-worktree.ts:35–56,122–141`). Guard approval remains a separate control, and strict posture may refuse the shell shape. No destructive runtime test was performed.

Require a per-repository pool transaction and durable per-worktree lease before reuse, record path identity and dirty state, and issue fresh worktree names when ownership or cleanliness is uncertain. Cleanup should verify that a worktree is still owned by the same attempt and preserve dirty work on ambiguous state. The spawnSync listing at `best-of-n-worktree.ts:29–32` has no explicit timeout; use a bounded, asynchronous Git query with explicit error handling.



### Programmatic tool calling and delegation

- **High on the ambient code-mode route — inner side effects can report success without a receipt.** The parent accepts keyed child frames and serializes tool RPC. It picks the tool, checks Guard/approval, invokes the local handler directly, then attempts a receipt. The receipt exception is discarded and the original tool result is returned (`app/src/tools/codemode.ts:804–891,929–945`). A program can therefore continue after a successful inner effect with missing audit evidence. Route effectful subcalls through the same supported effect/settlement boundary as ordinary turns and stop on unresolved evidence. Test the ambient route separately from the kernel-owned route, including nested persistence failure and cancellation.
- The separate `code_mode_vm` tool validates a program and runs it in a fresh `CodeModeExecution` cell with an initial fuel budget and no registered host modules (`app/src/tools/code-mode-vm.ts:132–150`). This tool is distinct from the child-process JavaScript runner and does not establish its isolation properties.
- The `agent` tool delegates through the supplied runtime callback. Best-of-N for the code profile can ask that callback to use a worktree workspace (`app/src/tools/agent.ts:64–109`). The tool wrapper itself creates no separate OS security boundary. Delegated runtime scope, inherited authority and budget aggregation require tracing through the actual callback and testing cancellation across all live attempts.



### Delegated agent runtime ownership

**High — delegated sessions are inserted and written without holding their own session owner.** The production callback runs a nested loop in the same process, sharing the parent provider, store, kernel, abort signal and budget ledger (`app/src/core/index.ts:1946–1975`). `runNested` inserts an ordinary session row (`app/src/core/subagent.ts:207–227`; `app/src/core/session.ts:531–558`) and calls `runTurn` without acquiring its own owner lease (`subagent.ts:257–311,373`). It attaches tool admission to the parent's FIFO row, which is a different session ID. The child can be listed or selected by ordinary session lookup while an independent recovery claim sees no child owner row. A concurrent attach racing active child writes is inferred from these code paths; it has not been reproduced through the public runtime. Hold and fence a child ownership epoch from creation through final settlement, or mark child sessions as non-attachable until settlement and enforce that restriction inside recovery acquisition.

The callback passes the parent's cancellable signal and creates a step-limited child of its shared ledger. The loop receives a preset tool filter, inherited permission mode (read-only for the never preset), and an empty parent-lease list. This is authority narrowing inside the shared runtime. The optional Best-of-N workspace changes the loop/workspace argument without constructing a separate store or kernel; qualify effects against the kernel's actual launch binding rather than inferring isolation from the worktree path.



### Transcript confidentiality and mirroring cost

- **High where workspace ACLs are shared — SQLite stores replay content without enforcing owner-only ACLs on Windows.** `contentForStorage` returns prompt strings unchanged and preserves structured parts (`app/src/core/chat-content.ts:55–61`). `appendMessage` inserts them into the workspace DB (`app/src/core/session.ts:647–659`). The audited SQLite mode helper returns immediately on Windows and suppresses chmod failures on Unix (`session.ts:65–82,432–440`). Actual access therefore depends on inherited DACLs or resulting Unix permissions. Exposure to another account was not demonstrated. Enforce and verify owner-only permissions at creation on each supported platform, including SQLite sidecars and quarantined copies, and surface unsafe existing state before storing sensitive content.
- **Medium — live Markdown mirroring repeatedly reconstructs the entire transcript.** Once admitted, `mirrorTranscript` checks row count and cursor, then loads all history to append only the missing suffix (`app/src/core/index.ts:662–676`). It is invoked from turn events. This adds synchronous database and file work as the session grows, independently of provider compaction. Fetch by stable message cursor, deduplicate durably, and measure multi-turn time and allocations with recording enabled. Markdown formatting masks recognized secrets (`markdown-transcript.ts:307,320–321`); that masking does not imply equivalent SQLite redaction.



### OAuth callback, refresh and logout

- **High — a refresh can overwrite a completed logout.** Refresh holds a provider refresh lock across the exchange, rereads the credential afterward, and only short-circuits when a replacement credential exists with different tokens (`app/src/core/auth/refresh.ts:60–109`). If the reread is empty, execution proceeds to write the refreshed token. Logout deletes the credential without acquiring the same provider refresh lock (`auth/login.ts:82–86`, `auth/store.ts:75–82`). This is a source-confirmed race, with no live-provider reproduction. Make refresh completion conditional on the exact stored version read before transport, fail if the credential was deleted, serialize logout and login with the same versioning discipline, and invalidate the cached generation on deletion.
- **Medium — token exchange and refresh lack a request deadline in the inspected call sites.** Both await fetch and response parsing without a signal; the refresh lock's timeout applies to acquisition, not to holding the lock (`auth/login.ts:51–65`, `auth/refresh.ts:60–85`, `auth/oauth-lock.ts:22`). A stalled exchange can wedge login or retain refresh ownership until the request settles. Introduce bounded, abortable transport and body reads and test local timeout and logout races.
- The callback binds loopback, validates path and state, and login sends PKCE verifier during the exchange (`auth/callback-server.ts:39–59`, `auth/login.ts:23–54`). Callback `stop()` only stops the listener, leaving the pending timer and promise active until timeout. Startup logs the authorization URL, including state, to stderr; error handling includes remote error body text after full buffering. Minimize credential-adjacent diagnostics, clean up on every exit path, and validate token expiries before converting them into dates.
- The credential DB stores access and refresh tokens as SQLite text. The explicit confidentiality control observed is best-effort mode setting after DB open, with no Windows DACL verification in this helper (`auth/credential-db.ts:44–78`). Qualify effective at-rest permissions for the database, migration inputs and temporary files, and use an OS credential store where available.



### Release decision and audit coverage

**Hold release.** The local coverage register (`docs/AUDIT-COVERAGE.md`, untracked) inventories 1,610 tracked paths and 384,348 text lines from the inspected working tree. It distinguishes paths cited in this audit from pending analysis. The full line-by-line audit remains open.

| Priority | Release gate | Current evidence |
| --- | --- | --- |
| 1 | Ship an install that starts from an empty prefix, verifies the expected kernel and helper, and completes a mock turn. | Windows installer reported success while its installed launcher failed. Package definitions and artifact provenance remain open. |
| 2 | Contain children from process creation, verify filesystem object identity at use, and prove cancellation, successor isolation, and honest platform egress. | Windows wrapper ordering, read/write pathname gaps, and ACP/kernel cancellation gaps are source-confirmed. Platform isolation and task-lifetime tests remain open. |
| 3 | Make audit, approvals and session ownership recoverable and idempotent. | Windows audit RPC timed out. Guard lease persistence and session ownership have separately verified gaps. Fault-injection and restart qualification remain open. |
| 4 | Qualify long-running turns under repeated effects, provider failures, transcript growth and concurrent sessions. | Provider subset passed. Windows TUI suite failed. Owner history, transcript and provider frame work need instrumented limits and an isolated cross-platform rerun. |
| 5 | Verify external surface and credential boundaries, then freeze release docs and distribution terms. | The daemon smoke, registry identity trace, OAuth logout race and transcript ACL gaps identify outstanding controls. Live and packaged acceptance remain open. |



### Packaged launcher acceptance detail

The Unix launcher enters `app/src/cli.ts`; both Windows source launchers enter `app/src/main.ts` directly. The Unix wrapper sets a default studio UI mode. The CLI wrapper handles a sole version argument from the package JSON and exits before importing the runtime (`app/src/cli.ts:7–13`). The Homebrew smoke checks only that version output. A passing version smoke cannot attest that the runtime loads, honors the environment boundary, starts a verified kernel or executes a turn. Add an installed mock-turn smoke that uses an empty workspace and a disposable user config, verifies kernel trust and fails on broken imports or unknown audit settlement.



### CI and manifest coverage

The cross-platform workflow runs Rust tests and a release build, installs locked Bun dependencies, runs source typecheck, then selects CLI, eval and ops tests. It does not select the full `tests/tui/` suite or the reproduced clean-prefix installer smoke (`.github/workflows/ci.yml:91–125`). Bun test configuration sets `HZ_SUPERVISOR_LEASE=0` (`app/bunfig.toml:8`), so default-environment app tests cannot qualify enabled supervisor-lease behavior unless their harness explicitly restores it. Verify installed TUI and headless commands with production lease settings and add a scoped test for competing runtime owners. Typecheck includes `src` with `strict: false` (`app/tsconfig.json:8,14`); it does not cover test sources. The selected CI files have been read in full, while hosted run status has not been verified.



### Dependency resolution and build identity

`app/bun.lock` pins the three declared direct development dependencies and contains platform-specific optional TypeScript compiler packages with integrity strings. The listed optional platforms do not imply every binary is installed on Windows. A read of `kernel/Cargo.lock` found 73 package entries, including the local kernel. Every registry entry lists a checksum. Native Windows `cargo tree --locked --offline --edges normal --prefix none` exited 0 and reported 47 distinct displayed package/version nodes, including the root. The native normal graph displayed only `windows-sys 0.59.0`; the lockfile also contains 0.52.0. This resolves the ordinary dependency tree on the current target; it does not prove linker reachability, development-only or other-target closure, dependency vulnerability status, or shipped artifact contents.

Both lockfiles pin dependency resolution. The workflow selects Rust stable and Bun without a locked toolchain version, and references actions by moving tags. Locked dependencies plus remapped paths are insufficient to establish reproducible release bytes across runners. Pin the release toolchains and action revisions, produce per-target artifact digests and dependency inventories, and compare independently built artifacts. Record which build supplies the shipped kernel pin.



### Windows artifacts in the checkout

The present release `hz-kernel.exe` SHA-256 exactly matches the tracked `kernel/kernel.sha256.win32`. The present debug executable differs. The two generic tracked pins, `app/kernel.sha256` and `kernel/kernel.sha256`, agree with each other and differ from the Windows release digest. Do not substitute one pin for another across platforms or profiles. The existing sandbox helper and standalone app can be hashed, but no helper/app digest was found among the tracked SHA-256 manifests. The existing `dist/hzcode.exe --version` returned 0 and reported 0.1.0 from an empty temporary working directory. This tests the wrapper fast path only and does not prove provenance from the audited commit. Independently rebuild, verify both binary identities, test a full installed turn, and verify the install selects the target-specific pin.



### Standalone Windows offline turn

The existing `dist/hzcode.exe` completed an offline `--mock -p hello --output-format json` run in 5,954 ms from an empty temporary workspace with a minimal environment and no explicit kernel. It emitted one successful JSON result and read-only posture. A second run with an explicitly supplied release kernel path and matching checksum under require-pin mode completed in 6,374 ms and also emitted read-only posture. Its workspace contains a session JSONL event chain and head. The second smoke has no direct attestation of which transport wrote that chain, so trusted dispatch and installed discovery remain unproven from these results. Both runs exercised the full mock provider turn rather than the version shortcut; neither exercised a tool effect or the loose installer.



### Packaged kernel trust diagnosis

Under the earlier synthetic minimal Windows environment, `dist/hzcode.exe doctor --json` returned exit 1. It confirmed the supplied release kernel path and matching pin, then reported a kernel selftest failure because `USERNAME` was unavailable for the Windows state ACL. This missing variable was a consequence of the audit's minimal environment, not evidence that an ordinary interactive Windows launch lacks it. The kernel's Windows state permission helper explicitly requires that variable (`kernel/src/permm.rs:148–156`). Re-running with the OS account name present hit the 20-second outer deadline before returning diagnostic JSON; no stronger trust result can be inferred. Qualify the executable in both ordinary and reduced account environments, and derive the Windows ACL principal from the process token rather than an environment string where service or automation launches are supported.



Direct invocation of the same digest-matching Windows release kernel with the account context restored, `--selftest --state-dir <empty-temp>`, exited 0 in **16,962 ms**. Its summary was **40 checks, 1 skipped**. The skipped test was the positive Windows kernel shell execution fixture, so this run does not qualify that route. The test cleaned its scratch state. This separates a passing standalone kernel self-test from the previous whole-doctor 20-second timeout; phase timing across the complete doctor remains open.

The current Windows ACL helper calls `icacls /inheritance:r /grant:r <principal>` synchronously (`kernel/src/permm.rs:159–176`). The inspected test checks absence of inherited ACEs (`193–213`), which does not establish removal of pre-existing explicit ACEs for other principals. Verify the final DACL against the intended SID allowlist, and measure repeated ACL subprocess cost before attributing observed runtime latency to it.



### State-write permission ordering

`permm::write_new` opens an existing file with truncation before applying the Windows file DACL (`kernel/src/permm.rs:111–125`). An ACL failure can therefore return an error after an existing target has already been truncated. On Unix the 0600 mode passed to open applies at creation; pre-existing file permissions are not corrected by that flag. The append helper similarly checks Windows permissions by path after opening a handle (`permm.rs:88–106`). Bind permission setup to the opened object and use exclusive owner-only creation of a sibling plus verified atomic replacement for mutable state snapshots. Confirm a failed permission operation leaves existing bytes intact. This is a source-level ordering finding.

The JSONL sync helper defaults to syncing each record, allows explicit test/fast disable, and treats parent-directory sync as best-effort on Unix and a no-op on Windows (`kernel/src/jsonl_append.rs:11–50`). Its tests check configuration and successful calls, not power-loss behavior. Keep the durability claim scoped to the observed filesystem operations until crash and restart qualification.



### Kernel supervisor lock identity

The Windows debug test executable from the locked Cargo test run passed the two supervisor lease tests in a separate process with its temporary user state. These tests acquire the lock twice in one process and retry after release. They do not test independently launched kernels. The purported host lock is keyed by a path derived from environment and includes a relative fallback if the per-user variables are absent (`kernel/src/host_supervisor_lease.rs:25–65`). Its diagnostic describes platform capability rather than whether a lock is enabled or held (`68–106`). Both supervisor layers permit `HZ_SUPERVISOR_LEASE` to disable acquisition. Scope the single-owner claim to a shared resolved lock path and active lease policy until the name is anchored to trusted account identity. Verify across separate processes, changed working directories, and distinct workspace roots.

The native lock holds a stable open file handle. Both nonblocking supervisor acquisition calls collapse open and OS lock errors into the same held-lock status (`kernel/src/os_file_lock.rs:29–35`, `host_supervisor_lease.rs:116–132`, `supervisor_lease.rs:46–65`). Preserve the OS error and distinguish actual contention from filesystem, ACL, and unsupported-lock failures. The per-state fallback PID diagnostic reads `hzk.pid` while the regular acquisition writes the PID to the lock handle, so that diagnostic can be unknown without proving the lease is absent.

A Windows release-binary smoke additionally launched two independent stdio kernels with separate state directories and one synthetic profile. The first returned ping version 0.1.0, the second exited 2 with supervisor.host_lease_held (pid=unknown), and after the first closed its stdin a successor in the second directory returned ping version 0.1.0 and exited 0. This verifies contention and graceful release for a shared resolved lock path. Abnormal exit and differing host lock paths remain separate cases.



### Windows sandbox capability reporting

The existing Windows release helper returned exit 0 from `--probe`, listing UI isolation, restricted-token probing and low-integrity probing in `enforced`. Its Job Object setup propagates failure for the extended limits but discards the UI restriction setter's return value (`kernel/src/bin/hz_sandbox_exec/win_impl.rs:165–206`). The token probe runs independently of the ordinary launch, which starts a standard Command and assigns it to a Job Object afterward (`210–286,325–355`). Thus the observed probe success does not establish applied UI limits, restricted token launch or low-integrity launch. Separate capability probes from enforced dimensions, require successful configuration or report unavailable, and verify the child token and Job Object on the actual launch path. This pass did not induce a platform failure.

A benign Windows helper launch using the native absolute cmd.exe spelling and a disposable working directory returned exit 0 and the expected version output, matching direct process execution. A follow-up matrix held the command arguments constant and varied working directory and executable path spelling. Native backslashes succeeded from both the checkout and the temporary workspace; forward slashes returned exit 1 with a filesystem diagnostic in both helper runs. Direct launch in the temporary workspace also failed with forward slashes (a different command syntax diagnostic) and succeeded with backslashes. The behavior follows path spelling in these runs and is not unique to the helper. The exact Windows command-line parsing cause remains unverified. These checks exercise ordinary helper dispatch, with containment still to be attested on the actual child.

The Windows helper usage advertises `--mode`, but its parser only handles workspace and proxy port and skips other tokens (`kernel/src/bin/hz_sandbox_exec/win_impl.rs:289–317`). The ensuing launch uses the same Job Object settings regardless of requested mode. Treat wrapper modes that require filesystem or network restrictions as unsupported unless an independently verified mechanism supplies them, and reject malformed options before launch. This is a source-level finding.

The application does not accept the Windows helper's direct probe as its live canary. `app/src/core/sandbox-spawn.ts:276–285` returns a failure on non-Linux platforms before executing the canary. In the inspected `spawnOwned` path, required wrapping converts a failed canary or posture into a refusal, while optional wrapping can still launch without confinement (`app/src/core/owned-spawn.ts:189–219`). This narrows the standalone helper mode finding: acceptance by the helper does not prove this application caller accepts Windows confinement. Distinguish a required sandbox refusal from an optional unwrapped run in release tests and user-facing status.

### Application sandbox helper identity

`resolveSandboxExecBinary` checks path existence for an override or the release/debug candidates; the default candidates are unsuffixed, even on Windows (`app/src/core/kernel-client.ts:140–148`). The audited application wrapper path does not apply the kernel's digest check to the companion binary. On Linux, the probe cache keys on helper pathname and requested policy, with no file identity or digest (`app/src/core/sandbox-spawn.ts:148–165,297–302`). A cached decision therefore cannot attest that the bytes later executed from that path are the bytes previously probed. Publish and enforce a target-specific helper pin, bind cached evidence and spawn to the same executable identity, and add a benign packaged discovery check for supported platforms. This trace is limited to the application wrapper path.

### Kernel trust and digest defaults

With no expected digest, default auto mode admits an unverified executable (`app/src/core/kernel-pin.ts:130–134,217–237`). KernelClient refuses configured mismatches before spawning, but on successful ping its direct launch marks the connection trusted even with an unverified pin (`app/src/core/kernel-client.ts:270–295,468–484`). The digest and spawn use a pathname in separate steps (`287,407`). For production, require a known target digest, bind the launch to the verified binary identity, and distinguish peer connectivity from artifact verification in diagnostics. This is a source trace; no executable substitution was attempted.

### Kernel environment and persistent MCP child identity

KernelClient passes a full environment snapshot to the Rust sidecar, replacing only the launch workspace binding (`app/src/core/kernel-client.ts:407–420`). This gives the kernel access to provider credentials present in the application environment. The inspected Unix direct runner clears environment for its child and restores an explicit spec, and the Rust MCP runner clears environment and composes a baseline plus configured overrides (`kernel/src/effect_host.rs:1306–1312,4357–4378`). Use an explicit sidecar allowlist with a separate approved configuration transport.

Persistent MCP lookup removes a process-global entry by server ID. Where it compares identity, it checks argv and resolved cwd, without incorporating the just-parsed environment or current sandbox policy (`effect_host.rs:4190–4198,4552,4585–4621`). A still-running child can therefore carry stale launch configuration after a config change. Bind reuse to the authenticated server configuration and policy generation, including environment identity without exposing its values, and retire the child on change or revocation. No live credential was used to test this path.

### Persistent MCP process bounds and error cleanup

**High reliability finding.** On a Rust MCP initialization or transport failure routed through `mcp_fail`, the kernel reads child stderr to EOF before killing the child (`kernel/src/effect_host.rs:4389–4405`). The 512-character clipping happens after an unbounded read. A child still holding stderr open can outlast the request timeout, and a noisy child can block on stderr because no concurrent drain is started in this launch path. Use bounded concurrent output collection and terminate the child before awaiting stream EOF; ensure cleanup has a separate deadline. This is source evidence, not a reproduced deadlock.

Successful persistent sessions enter a global map without a visible capacity or idle expiry at insertion (`effect_host.rs:4182–4210,4497–4509,4720–4727`). Explicit removal kills and waits for the child, but lifecycle and shutdown coverage remain open. Enforce a bounded session pool and verify revocation, idle expiry and kernel shutdown.

### Rust MCP wire deadlines and response correlation

**High reliability finding.** The Rust MCP reader checks its monotonic deadline before blocking in `read_line` (`kernel/src/effect_host.rs:4134–4169`). A silent child or a child holding a partial line open can leave that operation pending beyond the deadline, independent of the stderr cleanup issue above. The reader also imposes no frame byte limit. Route pipe reads and writes through bounded interruptible I/O, cancel and reap on timeout, and refuse over-limit frames before parsing.

The reader returns the first nonempty parsed JSON value. The persistent path sends a numbered request, then accepts result or error without matching the response ID (`effect_host.rs:4220–4252`). An unsolicited notification or stale response can be treated as the current response. Correlate strictly against the request ID, handle known notification frames separately, and bound unmatched messages. Both findings are source-confirmed; no hostile child was run.

### Kernel transport frame bounds

**Medium — kernel NDJSON limits differ by transport.** Unix sockets parse through `read_bounded_line` and terminate oversized connections, while stdio collects full lines through `stdin.lock().lines()` before parsing without a comparable byte bound (`kernel/src/socket_serve.rs:225–245`, `kernel/src/main.rs:428–448`). The app client accumulates output until newline without a frame cap, and diagnostic retention caps line count rather than bytes (`app/src/core/kernel-client.ts:571–604`). Stdio also discards response serialization, write and flush failures (`main.rs:450–452`). Share a byte-bounded reader and explicit writer error handling between transports, cap individual diagnostic lines, and test orderly closure and error reporting through the product entry point. This is source evidence; no oversized input was sent.

### Unix socket connection and endpoint ownership

The server validates same-UID peer identity before reserving a connection slot, then holds that permit until the connection handler exits (`kernel/src/socket_serve.rs:171–195`). The bounded reader limits frame bytes but the inspected connection handler has no idle, read, or write deadline (`215–265`). An authorized client that leaves a connection open can retain a scarce slot until it closes. Use separate idle and frame-progress deadlines and release slots on expiry. At startup the configured socket path is unlinked without verifying that the entry is a stale socket owned by this instance (`121–139`). Validate endpoint type and directory identity, and fail safely when ownership is ambiguous. These findings are based on source; Unix socket runtime verification remains open on the Windows audit host.

### Detached kernel seal completeness

`assertSupervisorBinarySeal` accepts when both the disk and peer digests are absent, and permits a single available matching digest (`app/src/core/kernel-binary-seal.ts:11–38`). The reattach caller sets trusted mode after this assertion and epoch validation (`app/src/core/kernel-client.ts:303–333`). Thus a successful assertion is not proof that all three digest sources were present. The diagnostic also says an invalid on-disk seal will make reattach refuse, while the assertion receives only a parsed digest or undefined. Require the verified expected digest, valid disk seal and live digest in production detach mode, explicitly label any legacy compatibility mode, and test missing and malformed seals separately. Source trace only.

### Unix reattach metadata trust

The client liveness helper pairs a positive PID accepted by `kill(pid, 0)` with a pathname existence check and prefers the recorded socket path. Neither check ties the listener to that PID; the client connector does not obtain a peer PID or UID and has no explicit connect deadline (`app/src/core/kernel-socket.ts:109–183`). The kernel-side same-UID check applies in the opposite direction. Bind the connected endpoint to the expected account and process identity and use a bounded connect.

The persistent reattach control secret is written by pathname with best-effort chmod and read with only content format validation (`kernel-socket.ts:35–57`). Require a verified state directory and atomic, owner-only no-follow storage for this authority-bearing value. Validate ownership, permissions and type on the open handle before accepting it. No redirection or secret exposure was reproduced.

The Windows permission unit subset from the existing debug test executable passed 5/5 with Windows account context present. Without it, 2 passed and 3 failed at ACL setup with `USERNAME is unavailable`. The full Rust suite was still running and emitted no new output on this check; the filtered run does not resolve the guard rate-limit failure or the remaining suite.

Three isolated Windows event-log unit cases from the existing debug test executable passed: malformed record reads are rejected with the affected line number, and appending to a rewritten or truncated tail under a warm cache is refused (`kernel/src/eventlog.rs:1194–1283`). Each ran in 2.65–3.75 seconds with Windows account context. These cases use three-record scratch streams and exercise neither the 20,000-row stress test nor interruption between record sync and head replacement.

### Event query verification and resource bounds

`log.read` and `log.verify` are distinct RPCs (`kernel/src/protocol.rs:404–417`). The read operation checks JSON syntax for visited records, treats a missing or non-unsigned sequence as zero, and does not verify hashes, chain continuity or the anchor (`kernel/src/eventlog.rs:293–344`). It applies the result limit only after `read_lines` collects the entire stream into a vector (`1117–1130`). A bounded result page therefore still incurs whole-file disk and heap work and does not verify the audit chain. The TypeScript fallback goes further: it reads and splits the whole file, parses all records, silently drops malformed lines, then filters and slices the resulting objects (app/src/core/kernel-local.ts:214–225,360–373,453–460). The same caller can receive an explicit corruption failure on the Rust route and a shorter successful page on the fallback route. Align the two contracts and make malformed records observable in both. Expose an explicit verified read contract for integrity-sensitive consumers and apply cursor and byte limits during streaming, with checkpoints where necessary. The three focused integrity tests above cover malformed reads and append refusal, not verified pagination.

### Receipt snapshot and issuer verification

`Receipts::verify` reads the data and head separately without the issue lock, then checks issuer stamps and optionally requires keyed v2 receipts (`kernel/src/receipts.rs:180–232`). A cooperating issuer can update between the read and head check, causing a transient chain refusal. `read_verified` holds the issue lock and parses the same bytes it checked for chain integrity, but does not run the issuer-stamp or strict-v2 checks (`240–265`). Owner execution and the reconcile barrier call both checks; recovery calls the linkage helper directly (`kernel/src/effect_owner.rs:1066–1072,1268,1958–1962`). Scope claims to the exact entry point. Consolidate chain, issuer and strict-mode verification in one locked snapshot for authority-sensitive consumers, and test an append concurrent with verify. No tamper outcome was reproduced.

### Receipt issuer key initialization

The kernel loads or creates its issuer key before entering `serve`, which takes the host and state-directory leases (`kernel/src/main.rs:265–326,382–396`). The key loader tests file existence and then creates through a truncating writer without exclusive create (`kernel/src/receipt_issuer.rs:15–38`, `kernel/src/permm.rs:111–125`). Two cooperating starts on fresh state can reach initialization before the lock decides the winner. A later write could leave the active process using a key different from the persisted one. Bind creation to state ownership and use exclusive, atomic persistence with readback. The loader reads by path and checks hex syntax; add handle-bound owner, permission and type checks. This startup race is inferred from source. The two Windows issuer unit tests passed; they cover deterministic HMAC verification and sequential reload, not concurrent initialization.

### Receipt v2 field binding

The v2 receipt preimage binds each present effect, postimage and child linkage field, while legacy v1 keeps its original preimage (`kernel/src/receipt_schema.rs:6–35,122–140`). Schema validation helps bound child ID counts and postimage row counts, but a postimage digest can be any string (or any nonempty string in a row); this layer does not establish SHA-256 format, canonical path, or the correspondence of the digest to disk bytes (`60–117`). Keep receipt authentication and independent effect evidence distinct. Require digest format and canonical path in a suitably versioned evidence schema, and verify each declared postimage using the EffectHost observation path. The schema unit fixture explicitly uses short digest strings while verifying binding and shape.

### Receipt file postimage observation

The observer uses two independent full `fs::read` operations by pathname and compares their SHA-256 results (`kernel/src/receipt_postimage.rs:16–46`). A match establishes agreement of observed bytes, without proving the two reads used the same object, that the path remained contained, or that the file did not change and return to the same content. The helper itself has no byte ceiling or handle-bound type check. The OwnerLog path calls it for settlement evidence and latest postimage verification (`kernel/src/effect_owner.rs:646,864`). Use verified, bounded streaming reads and include object identity in the evidence where the guarantee requires it. The 4 focused Windows tests passed and cover equality, mismatch, missing digest, and a small ordinary file; they do not cover concurrent replacement or large objects.

### OwnerLog postimage report scope

The report is scoped to latest settled file postimages and carries distinct counters for stream evidence, legacy-unverifiable effects, unsupported effects and unresolved effects. Missing postimages increments the legacy counter; an empty postimage set with stream evidence runs the stream verifier, while an empty set without it increments unsupported (`kernel/src/effect_owner.rs:775–799,955–979`). Legacy, unsupported and unresolved counts must be zero for overall success. A settled shell effect can still contribute only verified stream evidence, which cannot attest arbitrary filesystem or network effects. Release output should preserve these counters and the scope instead of presenting a generic pass. This was verified from the report implementation.

### Workspace root binding

WorkspaceBinding stores the normalized root plus device and inode; on Windows those numbers are volume serial and file index obtained from a transient handle (`kernel/src/workspace_binding.rs:26–84,101–134`). The binding validates the live root before a mutating request enters the owner dispatcher (`kernel/src/protocol.rs:711–730`). It does not retain the root handle and cannot itself bind later path-based file effects to that checked directory. Retain and use verified directory handles throughout dispatch or an equivalent platform-native boundary. Both focused Windows workspace-binding unit tests passed; they check a stable directory and replacement before validation, not replacement between validation and mutation.

### Detached supervisor epoch durability

The kernel treats missing, unreadable, corrupt and zero epoch records as no previous epoch and starts at 1. It increments with saturation and writes via the truncating state helper (`kernel/src/supervisor_epoch.rs:13–30`). The successful sequential 1-to-2 unit test on Windows establishes ordinary persistence only. This counter does not provide crash-monotonic identity if the record fails validation after an interrupted write. Retain a durable previous record using atomic replacement and sync, distinguish first initialization from invalid prior state, reject overflow, and test detached restart across interrupted writes.

### Kernel-side binary seal provenance

The detached kernel takes `current_exe()`, opens the resulting pathname and hashes all bytes read from it. It persists the result via the truncating state writer (`kernel/src/supervisor_binary_seal.rs:22–47`). This establishes the digest of the file opened by that path at check time, without independently attesting the original loaded image under path replacement. The Windows unit test passed: it compared two calls to the same hash helper and verified the seal could be read back. The test does not exercise the Unix detach runtime or artifact replacement. Use platform-attested executable identity and atomic seal publication, then validate startup and reattach across a controlled release upgrade.

### Unix peer credential policy

Linux accepts clients whose `SO_PEERCRED` UID equals the kernel real UID (`getuid`), without checking the available peer PID. macOS and the named BSD targets obtain the peer effective UID via `getpeereid` and compare it to the kernel real UID (`kernel/src/peer_auth.rs:85–142`). Document the real/effective credential rule and explicitly qualify execution under changed privileges. This is account-level authorization, separate from parent control and from client verification of the listening kernel. The unit test at `167–197` checks posture fields and compile-time branches; it does not connect a peer or exercise OS credential checks. Add real peer tests on Linux and macOS with ordinary account context and mismatched identities.

### Windows launch credential channel selection

The app listens on a randomized parent-owned named pipe, then gives the credential to the first accepted connection without checking its process identity (`app/src/core/kernel-client.ts:357–384`). If setup fails, the app writes a one-shot file using a POSIX-style mode argument without explicit DACL application at that file creation point (`391–398`). The kernel has a separate server implementation that queries the connecting PID (`kernel/src/control_auth.rs:148–169`), but the app path passes `--control-pipe` for the parent-owned listener rather than selecting that server. Do not count the stronger primitive's tests as verification of the shipped handoff. Use a peer-verified bootstrap and verify file ACLs before publishing any fallback secret. This is source evidence; no credential interception was attempted.

The 8 focused native Windows control-auth tests passed. The kernel-owned pipe cases cover expected PID, foreign PID refusal, local-only mode and chunked writes. Other cases cover one-shot file consumption, secret validation and bound mint authorization. The app-selected parent-owned pipe differs: the Rust client reads from the pipe with a cap of SECRET_BYTES + 3 but no explicit deadline, so byte limits do not bound a silent handoff (`kernel/src/control_auth.rs:80–94`). Keep the unit evidence separate from end-to-end parent-owned launch tests, and bound connect and credential transfer independently.

### Parent-control RPC authorization scope

The parent-proof guard covers receipt issuance, lease/grant mint, allowlist amendment, owner recovery and egress listener operations (`kernel/src/protocol.rs:419–425,476–477,515–516,583–584,784–785,801–802`). The guard fails closed for a workspace-bound kernel without a channel; unbound standalone stdio preserves compatibility, while unbound Unix socket authority operations refuse (`protocol.rs:160–171`, `control_auth.rs:334–347`). The public contract should label unbound stdio as an explicit compatibility mode and distinguish controlling-parent proof from human approval. Ordinary effect RPC uses a separate policy and workspace-binding path; this method list does not establish that all RPCs require a control proof. Add process-level parity checks for the shipped launch mode and a production refusal of unintended legacy mode.

### Human approval signer and replay scope

The signature payload binds intent digest, action kind, target, session, TTL, nonce and timestamp (`kernel/src/human_principal.rs:140–150`). Verification requires freshness and a pinned key in strict mode. When strict mode is off and no pin exists, the verifier can use the caller-supplied public key (`298–331`); the mint RPC still has its separate parent-control policy. Describe that result as caller-key proof, not independently verified human identity. The replay check stores nonces in a bounded process-local FIFO; oldest entries are evicted regardless of freshness, and restart loses the cache (`35–72,333–366`). Bind one-use approval consumption to a durable authority epoch and expiry, and define strict mode as mandatory where human authorization is claimed. Restart and eviction behavior are source-confirmed; no signed proof was replayed against a live kernel.

All 11 Windows human-principal unit cases passed, including tampered payload, pin mismatch or absence under strict mode, freshness rejection, payload delimiters and repeated nonce within the same process. This fixture directly invokes signature validation, without exercising product RPC routing, restart persistence or a full nonce cache.

### Signed approval to lease transaction

The mint RPC passes the supplied intent digest into signature verification (absence becomes an empty string), consumes the nonce, and then calls Guard to mint the lease (`kernel/src/protocol.rs:225–254,493–506`). Guard retains kind, pattern, owner, principal, expiry and workspace binding, but the persisted lease has no signed intent digest or approval ID (`kernel/src/guard.rs:854–895`). The verifier authenticates the signed claim; the lease does not itself retain that binding for later execution checks. Nonce consumption and approval snapshot persistence are separate, so an issuance error can strand the consumed proof and the previously documented in-memory lease. Bind the minted authority to the verified operation and commit its replay disposition together with durable lease state. This describes the inspected mint path; no retry against a live signed approval was performed.

### Guard session scope and compatibility

Guard ignores the caller lease array after wire parsing and uses its own held approval state (`kernel/src/guard.rs:648–651`). Held leases and grants with no owner are visible to any session; owner-scoped entries use a string match against the supplied session ID or a human-prefixed equivalent (`1495–1514`). Mint normalizes missing, blank and non-string session IDs to absent (`kernel/src/protocol.rs:865–888`); direct EffectHost authorization reads an untrimmed nonempty caller ID (`kernel/src/effect_owner.rs:1682–1685`). These rules implement scoping by a request label rather than authenticated identity. Require session binding in the product RPC contract, reserve ownerless grants for explicit legacy use, and align normalization across check and execute. This is source evidence; no cross-session approval use was exercised.

### Multi-target Guard admission

The app G1 decoder regards an ask carrying a nonempty lease ID as admitted (`app/src/core/guard-g1-wire.ts:60–71`). Owner authorization independently checks each target under Guard and requires the same shape. For rename these are source and destination (`kernel/src/effect_owner.rs:1814–1846,1849–1876`). An earlier target can consume its held lease before a later target refuses, because the loop has no reservation or rollback and Guard removes the matching lease immediately (`kernel/src/guard.rs:1033–1049`). The operation can fail before owner prepare while consuming an approval. Stage all target decisions, then commit consumption atomically with owner preparation, or return an explicit partial-consumption outcome. Runtime multi-target failure injection is pending.

### Guard policy loading and object validation

Guard uses built-in rules only for a not-found policy. Other read errors, malformed JSON, and unsupported rule vocabulary yield typed refusal (`kernel/src/guard.rs:405–409,1410–1473`). The loader reads the entire file by pathname before validation, then on Unix checks hardlink count with a second pathname lookup. The inspected branch has no file-type, byte-count, or rule-count cap and no equivalent Windows hardlink check. Verify owner, type and link state on a single opened handle and cap bytes and rules during load. Explicitly distinguish a first-run missing policy from unexpected disappearance where strict installations require an administrator-provided policy. This is source evidence; no live policy file was changed.

### Guard decision precedence and policy snapshot

- **Medium · Policy installation is sampled separately from rule loading.** `kernel/src/guard.rs:594–623` calls `Path::exists()` and then independently loads matching rules with `self.policy()?`. After matching denies return, the early shell/egress admission branch still uses the earlier existence result. A policy becoming visible between the two observations can supply an applicable ask rule while the early admission branch still treats the request as governed by defaults. This is a source-level concurrency finding. Return the explicit/default origin with the loaded rules and evaluate each request against that one snapshot. Test policy replacement concurrently with decisions and assert that every result corresponds to a complete policy version.
- **Verified decision ordering.** Shell exec-policy and network egress deny branches return before ordinary policy and lease evaluation (`kernel/src/guard.rs:483–589`). A matching ordinary policy deny returns before retained leases or grants (lines 602–619). With stable explicit policy present, matching asks are evaluated ahead of matching allows after the lease and grant branches (lines 657–759). This ordering is separate from authorization performed by tool handlers after the decision.

### Doctor Landlock verdict

- **Medium · Host metadata produces a green result without launch evidence.** `app/src/core/doctor.ts:1012–1029,2298` reads only `/sys/kernel/security/lsm`. Both readable outcomes return OK. The positive message goes further and says the helper applies a workspace filesystem fence, although this path neither runs the helper nor inspects the effective child launch settings. The nearby platform warning derives from a platform string alone (`app/src/core/sandbox-platform-honesty.ts:15–41`, consumed at `doctor.ts:1001–1008`). Report capability separately from effective enforcement and base the latter on a canary through the configured helper and launch path. Source verified. A Linux execution check remains outstanding.

### Doctor shell egress verdict

- **Low · The shell network warning describes a launch state it does not measure.** `app/src/core/doctor.ts:1034–1054` reports ambient egress in every branch and reads only the sandbox-disable flag and proxy configuration. In particular, it cannot distinguish a launch with child network disabled from a launch with ambient access. Its disable-flag comparison also differs from the kernel canary, which trims the value before comparing it to zero (`kernel/src/sandbox.rs:1146–1167`). Report the diagnostic as unverified until the effective child mode is resolved and the relevant network denial or routing check has run. Share normalized flag parsing across the diagnostic and launch-policy consumers. Source verified.

### Standalone kernel diagnostics

- **Low · Diagnostic exit status does not gate trust or echo correctness.** The kernel smoke script prints the startup mode and only calls ping for trusted mode. Read-only startup can exit successfully after cleanup (app/scripts/kernel-smoke.ts:8–19). The named-pipe probe prints the reply, never asserts the expected bytes, and explicitly exits zero after closing the listener (app/scripts/pipe-probe.ts:9–17). Running the pipe probe with Bun on Windows returned exit zero and printed received: echo:hello. It exercised Node-compatible pipe echo on that host; production kernel framing, authentication and lifecycle require separate checks. The standalone kernel smoke also returned exit zero on Windows. Run from app with Bun, it reported trusted mode, SHA-256 verification of the release kernel, and a successful ping carrying the temporary workspace binding and a Windows file-backed host lock. The reply reported socket serving unavailable. This verifies one startup and one RPC for the existing release binary, while the previously observed packaged TUI audit append timeout remains a separate runtime result. Git-tracked content contained no invocation by script filename. If these scripts serve as release gates, assert trusted startup and expected replies, add operation deadlines, and run the checks explicitly in CI.
### Event append timeout and fallback

- **High · A timed-out event append can fall through to the local event writer.** The client starts the deadline before entering its transport write chain and drops late responses while the request ID remains in its timeout cache (app/src/core/kernel-client.ts:622–628,750–786). The queue callback has no pending-ID check, so the deadline itself does not revoke a queued write. Once dispatched, Windows stdio serves the request synchronously through kernel.handle (kernel/src/main.rs:429–453). A transport failure rejects local replay of effect.execute, while log.append falls through to the local event writer (kernel-client.ts:805–806,1729–1763). An event can therefore be attempted at the fallback writer even when the original outcome is unknown. For spawned kernels, both writers receive the same state directory (app/src/core/kernel-client.ts:230,402–405) and target the same events directory and stream JSONL for ordinary stream names (app/src/core/kernel-local.ts:197–207,421–450, kernel/src/eventlog.rs:175–207). The TypeScript writer serializes with a promise map on its own instance (kernel-local.ts:183–194), while Rust takes its LockFile before reading the tail and choosing the next sequence (eventlog.rs:252–267). There is no shared lock in these paths. If writers overlap, both can base their append on the same tail. This source trace does not establish whether writers overlapped or which write committed during the TUI timeout. Skip undispatched expired writes, report dispatched timeouts as outcome unknown, and reconcile by stable event identity before retrying at an authoritative writer.
### Event stream identity

- **Medium · Event routing loses the logical identity at the filesystem boundary.** The Rust path encoder trims the name and replaces multiple distinct characters with the same filename representation (kernel/src/eventlog.rs:175–207). The record stores the supplied logical name (lines 262–267). The read path selects by encoded filename and sequence without comparing the stored stream to the requested stream (lines 293–332). Consequently distinct logical streams can share a sequence namespace and return each other's records. Stream verification receives the file and its head, without an expected logical name (lines 336–345). Use an injective, filesystem-safe encoding with an explicit legacy migration. Validate the stream identity during reads, append-tail loading and verification. Source verified.
### Audit evidence filesystem errors

- **Medium · Rust event verification can collapse failed filesystem metadata checks into absent evidence.** read_lines returns an empty vector when Path::exists returns false, and read_head maps a false result to HeadState::Absent (kernel/src/eventlog.rs:485–495,1117–1130). Path::exists discards metadata errors. If both checks encounter metadata errors, the verifier can receive an empty chain and absent head, which the zero-count branch accepts (lines 433–441,572–594). A readable existing head can independently yield a breach, so a failed log lookup alone does not always pass verification. Open directly and distinguish NotFound from other errors, propagate unreadable evidence, and exercise metadata and open failures separately. Source verified.
### Kernel request serialization

- **High reliability · One slow handler blocks dispatch across the kernel.** Startup shares one handle_gate between stdin and Unix socket handlers (kernel/src/main.rs:404–425). Both transports hold it through synchronous Kernel::handle (main.rs:432–452, socket_serve.rs:249–261). This serializes same-process event verification against other RPC appends, but also makes ping and status wait behind effects and full-chain verification. The effect route calls effect_owner::execute synchronously under the gate (protocol.rs:755–767). Additional accepted sockets do not provide dispatch concurrency. Give health and cancellation a bounded control path, scope locks to resource ownership and commit, and measure queue versus handler time. Verify responsiveness during a deliberately slow benign effect. Source verified. The Windows append timeout has not been attributed to this gate.
### JSONL helper parity

- **Low · Two writers interpret the sync setting differently.** Rust trims HZ_JSONL_FSYNC before recognizing disabled values (kernel/src/jsonl_append.rs:11–23). TypeScript lowercases without trimming (app/src/core/jsonl-append.ts:14–18). A whitespace-padded disabled value therefore changes durability and cost when switching writers. The TypeScript synced branches also ignore the returned write count before syncing (lines 56–58,71–73). Use one normalized configuration contract and ensure the entire record is written before acknowledging. All five TypeScript helper tests passed on Windows with Bun 1.3.14. They cover ordinary readback and sync call attempts, with short-write and crash recovery unverified.
### Runtime trust-mode documentation

Runtime startup can adjust the EffectHost posture after kernel startup and before assigning the permission mode (app/src/core/index.ts:2271–2295). With an untrusted kernel it honors the CLI opt-in only when EffectHost is off (lines 2335–2345). The README and security policy now state both conditions. The README also scopes the fallback compatibility claim to supported operations. Corruption reporting and timeout recovery differ as recorded in the audit above.
### Trust loss after startup

- **Medium · Session permission display can outlive kernel trust.** KernelClient switches mode on a transport failure and records loss of a previously trusted kernel (app/src/core/kernel-client.ts:257–260,642–655). RuntimeImpl stores untrustedReadOnly from its initial construction and permission mode queries and setters consult local state rather than current kernel trust (app/src/core/index.ts:373–377,450–453,1054–1082,2342–2345). The session can still display its configured mode after transport loss. The explicit kernel effect entry point independently rejects mutations after losing trust (kernel-client.ts:1993–2010). Report effective posture separately from configured permission, propagate trust changes to the session, and verify both presentation and dispatch when trust drops during a benign turn. This trace establishes a posture reporting discrepancy and the named effect refusal.
Release qualification still needs a Windows TUI rerun after tracing the audit-write timeout, an OS-specific containment test matrix, interrupted and concurrent session recovery tests, multi-turn resource and latency measurements, provider failure and cancellation tests, a clean install of packaged artifacts, and complete file-by-file coverage.


> **Handoff refresh (2026-11-10). This file is a dated record of the 2026-11-06 specification audit and is kept as written; the corrections below supersede it where the world has moved.**
>
> - **Scope has grown.** The document set is now `docs/00-index.md` through `docs/33-handoff.md` (docs 17 to 23 are still unwritten reserved numbers; 26 to 33 exist), `docs/_conventions.md`, `docs/audit/`, and the imported upstream research notes in `docs/research/` with pinned commits in `docs/research/upstream-pins.md`.
> - **"Every capability is DESIGNED" is no longer true.** A reduced runtime exists and is measured: 18 registered tools, 11 kernel protocol methods, 7 server protocol methods, 91 numbered rulings, 8 CI gates. On 2026-11-10 as root: `bun test` 1792 pass / 8 skip / 0 fail (1800 tests, 148 files), `cargo test --locked` 49 unit + 50 integration, `hz-kernel --selftest` 25 checks, `bash ops/gates.sh` 8/8. Per-feature status (DESIGNED, CODE_PRESENT, WIRED, TESTED, VERIFIED, RELEASED; nothing is RELEASED) lives only in `docs/28-implementation-status.md`.
> - **Ranges quoted below changed.** NF ids now run NF-001 to NF-075 (the V2 additions NF-069 to NF-075 were added in `docs/24`); the event count of 44 is the DESIGNED `hz.*` catalogue only: the shipped runtime writes 20 durable event types and none is an `hz.*` name (see `docs/06` "Implementation reality").
> - **The "no blockers" verdict was about internal consistency of the design, not about the code.** The code was audited separately: `docs/29-final-audit.md`, `docs/audit/reaudit-2026-11-08.md`, `docs/audit/external-audit-2026-11-08.md` and `docs/audit/competitive-viability-audit-2026-11-08.md`. Open items are tracked in `docs/33-handoff.md` sections 5 and 6 and `docs/30-steal-list.md` section 7.
> - **Raw audit outputs** referenced as `/tmp/audit-*.md` were never committed and no longer exist; the curated per-audit reports are under `docs/audit/`.


Date: 2026-11-06. Scope: `README.md` + `docs/` (00–16, 24, 25, `_conventions.md`) — 21 files, ~19k lines.

Five audits were run after the documents were written: requirements traceability, cross-document consistency, competitive-parity completeness, and two adversarial technical hole-hunts. Where a sub-agent died (provider failures), the audit was completed directly with scripted checks; raw outputs are kept outside the repo (per-audit reports under `/tmp/audit-*.md` at the time of writing).

## 1. Requirements traceability — PASS

Every capability family in the original brief maps to a document section: providers/models.dev (10 §3), tools (09 + README §3.2), TUI fullscreen+mouse and headless (13, 14), MCP client with OAuth (07 §2.5, 15), sessions/resume/compaction/checkpoints/rewind (12), subagents/skills/commands/plugins/hooks (08, 15), permission postures (11; `--yolo` arguments are refused by design — 09 §, D-8), sandboxing (11 §S5 + matrix), auth/OAuth + keychain (10 R17–R20), config merge lattice (ADR-008), LSP/DAP (NF-042 broker), ACP (07 §4.5, 15), OTel + instruction files (16, 10 R121/R125), web/desktop (14), self-improvement (08, 24 NF-010), and each reference's signature capability (24 Section A).

Earlier draft flags resolved by inspection: **guardian / gRPC index / coordinator / Computer Hub / autolearn / prewalk / embedded bash / repolint / leader fencing** are all present (24 A.2/A.5/A.6/A.7 rows; 15 Rhai/plugins; 11 `tools/repolint`; 12 §leader arbitration + 14 S37). **AGENTS.md/ZH.md** instruction hierarchy is specced at 10 R121 (most-specific-last, untrusted-content rules).

## 2. Cross-document consistency — PASS after fixes

Scripted checks over all files found and fixed 5 real inconsistencies plus 1 gap:

| # | Finding | Fix |
|---|---|---|
| C-1 | Three distinct `hz.` namespaces (RPC methods in 07, OTel attribute names in 16, BLAKE3 digest domains in 11, storage/manifest keys) were undocumented next to event names | `_conventions.md` §1 gains the **five-namespace register** (only §6 names are events) |
| C-2 | 15 event names coined by DESIGNED features in doc 24 were unregistered | 13 registered as **Reserved names** (`_conventions.md` §6; RC-11); 2 withdrawn |
| C-3 | `hz.receipt.unknown` / `hz.receipt.reconciled` (doc 24) collided with the canonical `hz.effect.unknown` / `hz.effect.reconciled` | Doc 24 §3.4 corrected; the retired names are marked withdrawn (RC-11) |
| C-4 | 14 proposed capability IDs were unregistered | Registered as **Reserved capability IDs** (`_conventions.md` §5; RC-11) |
| C-5 | Physical path `…/state/hz.db::events` (doc 05) disagreed with the owned layout `hzcode.db` (doc 12) | Doc 05 corrected to `hzcode.db`; logical `hz.db::` table prefix retained per 12 §naming |
| C-6 | Scheduler had timezone but no DST edge semantics (doc 08 R-85) | R-85 extended: wall-clock occurrences, explicit `on_absent`/`on_repeat` policy recorded in `ScheduleJobV1` |

Verified clean: product name/binary/aliases everywhere; no lingering `P0–P7` phase names; event count fixed at **44** and consistent across `_conventions` §6, doc 06 (all three count claims) and doc 24; NF range `NF-001…NF-050`; ADR range `ADR-001…ADR-016`; status vocabulary confined to the ladder; docs `17–23` cited only as `[planned]`; no unresolved cross-references among existing documents.

## 3. Competitive-parity completeness — PASS

Doc 24 Section A carries **117 rows across all eight references** (36 Inherit / 79 Supersede / 2 Reject) with upstream paths; Section B carries **NF-001…NF-050**; Section D records 20 rejected techniques and 2 rejected upstream features with replacements. Name-resolution sweep (this audit) confirmed the signature capabilities of every reference — including those the traceability audit could not locate by name — are mapped in Section A.

## 4. Technical hole-hunt — PASS on spot-check

The two adversarial agents for this dimension died mid-run; the checklist was then verified directly against the documents. All checked points are specced:

| Check | Where it is answered |
|---|---|
| Lease TTL, one-use binding, crash between issue and settle | 12 (lease expires by TTL, tree inspected, `UNKNOWN` quarantined); 11 lease rules |
| Unanswered `ask` | 09 R-tools-30 + failure table: `permission.expired` ⇒ denial for settlement (never auto-yes) |
| Scheduler catch-up, double-fire, jitter, DST | 08 R-85…R-92 (occurrence journal before run; deterministic jitter; bounded `max_catch_up`) |
| Compaction overflow / checkpoint bounds | 12 S-47 (≤ 32 checkpoints, 64 MiB/snapshot, 512 MiB/session; refusal, not eviction); 10 single provider-visible checkpoint rule |
| Truncation / binary / huge files / pagination | 09 R-tools-42 (16 KiB model-facing cap, 1 MiB pane, 64 MiB stream cap, `OutputTooLarge`); read tool line ranges |
| Paste, resize, no-alt-screen, narrow terminal | 13 R7/R10/R23 + NF-029 (both renderers, restore on panic) |
| Cancel / partial write | 03 (batch settles as a unit); 14 S48 (cancellation ⇒ terminal or `UNKNOWN`, never unreported) |
| Budget exhaustion mid-tree | 06 flow 6.13 (child terminal `budget_exhausted`; no borrowing); 08 budget rules |
| Team deadlock | 06 flow (quiescence-with-no-progress ⇒ `status:'deadlock'` with wait graph); 08 R-runtime-80 (acyclic by construction; timeout the younger wait) |
| Reconciliation owner & deadline | 11 (explicit reconciliation procedure; `UNKNOWN` never auto-retried); 06 flow 6.8 |
| Sandbox residual: deny vs degrade | 11 (caller states minimum per dimension; fail-closed) + NF-016 |
| Worktree pool exhaustion | 06 flow 6.13 (no new node launches; graph state returned for resume) |

## 5. Verdict

**No blockers. The spec set is internally consistent, traceable and complete as a design baseline.** The only thing “missing” is the one thing a specification cannot contain: implementation evidence. Every capability is `DESIGNED`; documents `17–23` are reserved-but-unwritten proposals tracked in `25-roadmap-and-glossary.md` §8; MCP/ACP revision pinning and similar items are recorded as open questions per document rather than hidden.

