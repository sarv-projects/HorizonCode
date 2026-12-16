# Handed-over `horizoncode-rust-merged.zip` — audit (2026-12-15)

> **Scope.** Read-only audit of `C:\Users\Sonali\Downloads\horizoncode-rust-merged.zip` (2,382 entries, 10.5 MB compressed) against this working tree at `e73ff65` (ruling 1399).
> **Verdict.** The zip is **this repo at commit `5b4e975` (ruling 1354) plus an undocumented, unintegrated Rust agent** (~336k lines, 665 new files). It builds and runs, but it implements a **second authority plane** that bypasses the kernel, and it violates three standing repo rules. **Do not merge it.** Six narrow ideas are worth harvesting (§8).

## 1. Identity and provenance

Verified by git-blob SHA-1 over every zip file against our history:

| Fact | Value |
|---|---|
| Base commit | `5b4e975` — "Win32 MCP spawn fixes … (1354)" |
| Tracked files byte-identical | **1,705** |
| Files differing from 1354 | **12** (banners/pins: `AGENTS.md`, `CURRENT_RUN.md`, `docs/{00,28,GOAL-PROGRESS,FULL-BACKLOG,AGENT-DOC-NAVIGATION}`, 2 test files, `kernel/kernel.sha256.win32`, `kernel/src/effect_host.rs`, `kernel/src/bin/hz_sandbox_exec/win_impl.rs`) |
| Files in zip only | **665** — `crates/` (661) + `Cargo.toml`/`Cargo.lock`/`rust-toolchain.toml`/`.cargo/config.toml` |
| Tracked files in repo only | **40** (`app/tests/**`, added by slices 1355–1399) |
| Git history in zip | none (no `.git`, no `target/`) |

So the 45 slices since 1354 are **absent** by construction: no `sqlite.exec` (1392), no compaction/spawn ledger allowlist (1370/1378), the 12-file diff even shows `kernel/Cargo.toml` **without `rusqlite`**.

## 2. What was added

| Path | Files | Lines | Content |
|---|---|---|---|
| `crates/opencode-ai` | 168 | 90,562 | upstream opencode Rust AI SDK + 10 HorizonCode provider features |
| `crates/{omp-diff,omp-vfs,omp-xfs,omp-ast,omp-edit,omp-iso,omp-vcs}` | 292 | 103,709 | oh-my-pi engines (edit modes, search, AST, ISO, VCS) |
| `crates/xai-*` (7) | 73 | 39,068 | grok-build stack (codebase graph, hunk tracker, ratatui, paths, tokens) |
| `crates/vendor/*` (2) | 35 | 84,286 | patched `grep-searcher` 0.1.18, `tree-sitter-go` 0.25.0 |
| `crates/hz-{config,core,providers,memory,mcp,codeintel,tools,tui}` | 87 | 8,873 | **new** HorizonCode agent layer (~5.8k LOC Rust + 2.3k `.scm`) |
| Root workspace files | 4 | — | 664-package lock, nightly toolchain, link hacks |

Vendoring is **faithful**: 512/539 upstream files are sha256-identical to `repo_take/{opencode,oh-my-pi,grok-build}`. The 26 modified files are dev-dependency stripping plus two stable-Rust fixes (`omp-vcs` `setsid` shim, one `xai-ratatui-textarea` clip guard). `crates/vendor/*` is byte-identical to oh-my-pi's own vendored copies (third-hand: crates.io → oh-my-pi → HorizonCode).

`docs/`, `research/`, `README.md`, `AUDIT.md`, `bin/`, `ops/`, `packaging/` are byte-identical to ours. **No zip doc mentions `crates/`, `hz-tui`, `hz-core`, or the merge** — the `docs/28` header still reads "rulings through 1354".

## 3. Build and wiring (Windows, this host)

`cargo metadata --no-deps` parses: 27 packages, `default-members = ["kernel#hz-kernel", "crates/hz-tui"]`.

| Crate | `cargo check` |
|---|---|
| hz-config, hz-providers, hz-memory, hz-mcp, hz-codeintel | **OK** |
| hz-core, hz-tools, hz-tui | **2 errors**, all from one `omp-iso` defect |
| hz-kernel | OK (still standalone) |

```
error[E0432]: unresolved imports `windows_sys::Win32::Storage::ProjectedFileSystem`,
              `windows_sys::Win32::System::LibraryLoader`
   --> crates\omp-iso\src\projfs.rs:154:13
```

Cause: `omp-iso` uses `windows-sys.workspace = true` but the workspace feature list omits those two features. Adding them in a scratch copy makes **every** crate compile (`cargo build -p hz-tui` → 5m 28s). Stable is impossible: the dependency graph pulls `xutf` with `#![feature(portable_simd)]`, so `rust-toolchain.toml` pins **nightly**.

Runtime spot-checks of `hzcode.exe`:

```
doctor  → [OK] hz-kernel --selftest: SELFTEST OK (40 checks, 1 skipped)
serve   → {"jsonrpc":"2.0","id":1,"result":{"name":"hzcode-rust","version":"0.2.0",…}}
-p "say hi" (no key) → [error] Provider request failed with HTTP 401: Unauthorized access
```

The 401 comes from the provider endpoint, so the LLM path is live, not stubbed. **It is a real agent.**

**It is not integrated.** `bin/hzcode*` is unchanged and launches Bun; `ops/build-binary.sh`, `packaging/homebrew/hzcode.rb`, and CI only build `--bin hz-kernel`/`hz-sandbox-exec` from `kernel/`; the TS app never references `crates/`; and the `hz-tui` binary is *named* `hzcode`, colliding with the Bun launcher on PATH.

## 4. The blocking issue: a second authority plane

`hz-tui` advertises itself as "backed by the hz-kernel trust authority" (`hz-core/src/lib.rs:364`). Measured against `docs/11` and the P0 spine:

| Our plane (shipped) | Zip's Rust plane |
|---|---|
| every effect admitted by kernel; deny > lease > ask | kernel called with **two** methods, both `guard.check`, only for `fs.write` (`hz-tools/src/lib.rs:74`, `:220`) |
| fail-closed when kernel untrusted | `if let Ok(decision) = …` — **fail-open**; only `deny` honoured, `ask`/`lease` ignored |
| `shell` / `mcp.invoke` / `git.commit` are kernel effects | `bash_exec` **never calls the kernel** — uses `hz-config`'s prefix allowlist (`permissions.rs`), bypassable via `rg --pre`/`find -exec` |
| receipts, leases, OwnerLog, postimage | **none** in `crates/` |
| untrusted ⇒ read-only | `KernelMode::Untrusted` is only *printed* (`hz-tui/src/main.rs:177`); never enforced |
| approvals park and are consumed once | headless uses `AutoApproveHandler` (approve-all); TUI modal covers `bash_exec` only, with session-wide "always allow" |
| mid-output failure surfaces verbatim (1284–1287) | **retries** mid-stream by re-prompting "continue seamlessly", after tools may have run |
| writes routed through kernel routes (1357–1398) | direct `std::fs::write`; `.omni/compaction/*.json`, `.hz/todo.json`, `.hz/sessions/*.jsonl` written ambiently |
| Landlock/netns/DACL/AppContainer; never claim shell-net enforced | `bwrap` only (no `--unshare-net`); Windows/macOS = plain `bash -lc` |
| per-project trust gate fails closed | `is_project_trusted` → `None => true`, **fails open** (`hz-config/src/lib.rs:155`) |
| checkpoint restore confined + pinned | `session_store.rs:169` joins checkpoint-supplied relative paths and writes them; `export_html_replay` writes a caller-supplied absolute path; replay HTML escapes only `& < >` |

Consequence: running this agent would make the product README's claim that every effect is kernel-admitted **false**, and it would bypass ~130 slices of guarded-route work.

## 5. Feature overlap (why most of it adds nothing)

| Area | Zip | Ours | Verdict |
|---|---|---|---|
| TUI | 1,511 lines / 4 files | 20,591 lines / 91 modules | ours is far ahead |
| Repo map | `hz-codeintel` 375 (PPR, damping 0.85) | `repo-map.ts` + `repo-map-ladder.ts` (PPR + aider weights 1271 + budget search + co-change) | duplicate, ours better |
| Hunk review | `xai-hunk-tracker` (live attribution + revert) | `tui/hunk-review.ts` (pure diff decisions) | ours is the review model; **attribution** is new (§8.4) |
| Memory/dream | `hz-memory` 417 (prune/dedupe documented but **not implemented**) | `memory/auto-dream.ts` + 2.8k lines | ours better |
| MCP | `hz-mcp` 287, **spec-violating**: no `notifications/initialized`, discards notifications, "Streamable HTTP" is a plain `json()` POST | 1.9k lines, real SSE, `mcp__` namespacing, EffectHost refusal | skip entirely |
| Providers/catalog | `hz-providers` 373, includes **fabricated NVIDIA model ids** to satisfy a test | `catalog/catalog.ts` 1,288 with precedence + tolerant decode | skip |
| PII/redaction | `PiiVault` 71, 7 regexes recompiled per call, no Luhn | `pii-vault.ts` 250, Luhn + caps | skip |
| Skills, session fork, share/replay, serve, web, prompt-cache keepalive | present | present, larger | duplicate |
| `AI!`/`AI?` | scan + **watch daemon with `--exec` auto-run** | `core/watch-comments.ts` pure scan (1275) — daemon deliberately deferred | see §8 note |

## 6. Licensing and bookkeeping (also blocking)

The wiring is clean of secrets, telemetry, bundled binaries and call-home hosts (checked: zero telemetry crates; only provider base URLs; only AWS doc/sample keys in `#[test]`). The **bookkeeping** is not:

- **`docs/11` X4** requires vendored code to carry its upstream notice. There is no per-crate `PROVENANCE`/`NOTICE`; `omp-diff`, `omp-edit`, `omp-vcs`, `omp-vfs` and 7 of 8 `xai-*` ship **no LICENSE file at all**.
- **`docs/30:34`** still asserts "no upstream file was vendored … Nothing in this list is DIRECT" — now false for 539 files.
- **`docs/LICENSE-STATUS.md`** forbids inventing a license on the owner's behalf — yet the workspace declares `license = "MIT OR Apache-2.0"`, `authors = ["HorizonCode"]`, `repository = sarv-projects/HorizonCode`, silently re-attributing MIT code (Stencil Labs / opencode) to us.
- Build hygiene: `nightly`, and `--allow-multiple-definition` / `/FORCE:MULTIPLE` to smother duplicate PCRE2 symbols from `pcre2-sys` + `libgit2-sys` — these hide real symbol collisions.
- Overlay hazard: the zip's `kernel/` is **older** than ours and drops `rusqlite`; copying the zip over the tree would regress the kernel. Dependency surface grows from **73** locked packages (`kernel/`) to **664**.

## 7. Why it was probably made

It reads as a parallel spike: prove that the five upstream engines can be unified behind one Rust agent with a `hzcode` binary. It succeeds at that — and stops exactly where our P0 spine begins.

## 8. Recommended action

**Do not merge the workspace.** Harvest these narrow, non-authority ideas, each as its own slice with RED-first tests and a `docs/28` ruling:

| # | Idea | Lands in | Why it matters |
|---|---|---|---|
| 1 | Tree-sitter definition extraction + the **58 `.scm` Aider queries** (MIT) | `app/src/tools/repo-map.ts` (`extractDefs`/lexical surface) + new query asset dir | closes the repo's own "AST still OPEN" residual at zero authoring cost |
| 2 | Bidirectional **scope graph** (go-to-definition / find-references) | `app/src/tools/symbol-graph.ts` (today lexical, importer-only) | genuinely new capability; `xai-codebase-graph` proves the shape |
| 3 | **Jujutsu (`jj`) support** | VCS layer beside `git_*` tools | **0 hits** for jj in `app/src`; `omp-vcs` has a working `jj-lib` implementation to study |
| 4 | **Hunk source attribution** (agent vs external edit) — *not* its revert path | `app/src/tui/hunk-review.ts` + `git.commit` pins (1308–1322) | sharpens selective commit; take the attribution model only |
| 5 | `AGENTS.override.md` precedence + `.jj` project-root marker | `app/src/core/instructions.ts:70,171` | small, compatible with peer-file precedence (ruling 9a) |
| 6 | Wider `SKIP_DIRS` (`deps`, `vendor`, `site-packages`, `.next`, `.nuxt`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `build`) | `app/src/tools/repo-map.ts:88` | 17 vs our 10 |

Deliberately **not** taken: the watch daemon with `--exec` (auto-runs the agent from file content with auto-approve — prompt-injection surface; if ever built, it must be kernel-admitted and park approvals), the MCP client, the session store, the hook runner, the provider registry, and the PII vault.

Separately: the zip's `crates/opencode-ai/CHANGELOG.md` shows ten provider features (Bedrock audio/video, Cohere tool images, Azure Claude prompt cache, Mistral content dedup, OpenAI persistent reasoning) that are **ahead of `repo_take/opencode` at `e63e5a4b`**. Worth checking upstream before our next pin refresh.

## 9. Method

- Blob identity: SHA-1 over `"blob <len>\0" + bytes` for all 2,382 files, compared against `git ls-tree -r` for `5b4e975`, `2dbac17`, `2bdca75`, `768f1c`, `e73ff65`; best match `5b4e975` (12 diffs, 0 missing).
- Structure: per-crate file/line inventory; `cargo metadata --no-deps`; `cargo check` per crate (nightly 1.102.0) in a scratch copy under `%TEMP%`; runtime probes of the built binary.
- Behaviour: full reads of `hz-core/src/lib.rs`, `hz-tools/src/lib.rs`, `hz-tui/src/{main,app}.rs`, `hz-config/src/{kernel_bridge,permissions,sandbox}.rs`, plus greps for every kernel method call site.
- Provenance/licensing: sha256 per file vs `repo_take/`, license/notice inventory, telemetry/secrets/endpoint scans.

No file in the repo or the zip was modified by this audit; the only in-tree change is this document.

## 10. Rust rewrite recommendation (measured 2026-12-15)

**Do not rewrite the agent, provider layer, or TUI in Rust.** That would add a second runtime/authority surface and the zip demonstrates the integration and policy risks. The current hot path was ranking, not an inherent need for Rust: after typed-array adjacency plus rank memoization, the Windows `app/` repo-map benchmark is ~3.2 s cold and ~0.18–0.33 s warm, versus ~7.1 s cold / ~3.6 s warm before this slice.

Profile breakdown on `app/` (1,506 TypeScript files, 11.6 MB including tests): file read ~630 ms; lexical definition extraction ~1,357 ms; identifier counting ~923 ms. Repo-map edge building measured ~278–695 ms depending on common-symbol edge cap. The old 30-sweep Map-of-Maps PageRank dominated warm calls (~2.5 s); the typed-array kernel removed that cost without a new runtime.

A Rust Tree-sitter probe is **not yet a demonstrated speed win**: parsing 604 source files / 6.64 MB took ~5.12 s on the first full scan (about 1.3 MB/s); a repeatedly parsed 129 KB file fell to ~32 ms after parser warmup. The WASM probe was ~0.7 MB/s. These measurements are not perfectly apples-to-apples with the lexical extractor, but they do not justify adding parser/runtime cost for speed alone. Tree-sitter could still be chosen for accuracy, as a separate goal.

**Recommendation:** keep the TS app dependency-free; optimize the measured TS hot paths first (ranking memo/typed arrays are landed). Revisit a standalone, optional `hz-codemap` Rust helper only if a reproducible release-build benchmark shows a material cold-scan win over the current cache-aware path. It must remain a pure data helper called by TS—not a second agent, permission gate, or effect executor—and must fall back safely when unavailable.
