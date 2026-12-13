# Master backlog — wave summary (residuals honest)

> **Goal: NOT COMPLETE.** **Backlog:** [`FULL-BACKLOG-2026-11-13.md`](FULL-BACKLOG-2026-11-13.md) only. **This file** = optional wave summary. **LICENSE deferred.**

## Legend

- **CLOSED / TESTED** — slice exists with named tests; may still have documented residuals.
- **PARTIAL** — reduced implementation; residuals listed.
- **OPEN** — not started or design-only.
- **SKIP** — explicitly not queued (do not re-open as greenfield).
- **DEFERRED** — owner/human or explicit defer (not incomplete by accident).

---

## P0 — prototype trust spine (none CLOSED)

### P0 completion bars (honest)

| # | Area | Shipped partial (rulings) | **Done bar** (not met) |
|---|---|---|---|
| 1 | EffectHost | **220–328**, **340**, **343**, **345**, **347–352** | Kernel owns mutations or refuses under product posture; `=require` covers fuzz/ast_edit gaps; less Bun apply_patch; doctor honesty for **effective** runtime mode |
| 2 | Postimage / Rust observe | **256–261**, **272**, **279–280**, **297**, **301**, **314**, **327–328**, **348–350** | Rust observes **all** mutating tools on kernel path; replay policy tested |
| 3 | R170 | **293**, **303–304**, **307–310**, **316–318**, **333–338**, **342**, **344**, **348–349**, **351** | docs/13 full per-resource barrier + latch-until-clean (not only opt-in block) |
| 4 | MITM / routed egress | **178**, **208**, **218**, **288–289**, **299**, **315–332**, **341**, **348** raw-shell refusal + disposable netns smoke (NOT product proof) | Default product netns-only egress E2E; JOIN parent plumb; TLS claims match capability; **never** shell-net `enforced` |
| 5 | LICENSE | **233** hygiene | **DEFERRED** — owner root `LICENSE` |

### P0 detail rows

| Item | Status | Residual / ruling |
|---|---|---|
| EffectHost five-phase settlement | **PARTIAL — TESTED** (**181**, **220**, **224**, **243**, **261**, **267**, **275**, **277**, **278**, **279**, **280**, **281**, **283**, **285**, **287**, **286**, **290**, **291**, **293**, **294**, **295**, **299**, **300**, **301**, **302**, **303**, **306**, **307**, **308**, **311**, **314**, **320**, **322**, **323**, **327**, **328**, **335**, **337**, **339**, **340**) | Durable `effects.jsonl` + attach reconcile (**224**, **338**); kernel `effect.execute` sandboxed fs/shell; `=default`/`=require` + **340** runtime spine; edit repair **335/337/339**; apply_patch require miss **323**. **Open:** full kernel ownership and default Bun ambient shell; general/full fs.edit merge and patch parity (unique relative-indent/trim/anchor reduced **345/347**); lint guarded via **347**; **349** terminal Rust refusal and multi-op patch early refusal; **351** adds direct Rust Guard authorization under the OwnerLog OS lock, both rename endpoints, launch-time product workspace binding and hashed consumed lease evidence. **352** product-launched Rust requires a private controlling-parent credential for lease/grant/allowlist and caller-receipt mint, refuses trusted-loss or strict untrusted local fallback; **OPEN:** independently authenticated human approval, universal effects and fs.batch |
| Receipt independent postimage | **PARTIAL — TESTED** (**174b**, **256–261**, **272**, **279–280**, **295**, **297**, **301**, **314**, **327–328**, **348–350**) | **348:** kernel issues its own receipt after observing participating direct Rust effects, and OwnerLog verifies receipt chain before later effects. **349:** additive kernel-double-read SHA-256 preimage pins for direct file effects. **350:** independently replays only the latest settled file postimage per path and exposes `legacyUnverifiable`/`unsupportedEffects`; no historic overwritten-file snapshots. **OPEN:** full historic replay, non-file/ambient effects, external TOCTOU |
| Session ↔ kernel / R170 | **PARTIAL** (**174b**, **235**, **293**, **303–304**, **307–310**, **316–318**, **333–338**, **342**, **344**, **348–351**) | **348:** direct Rust effects now serialize/chain prepare→observe→receipt→settle across kernel processes; UNKNOWN blocks subsequent kernel mutations. **349:** v2 executing/no-execute recovery + Bun guard preflight; **351:** direct Rust Guard policy admitted inside OwnerLog and dual-rename lease history (does not authenticate UI principals). **OPEN:** cross-process Bun/other execution ownership, executed UNKNOWN recovery, full docs/13 R170 |
| MITM / shell egress | **PARTIAL** (**178**, **195**, **208**, **218**, **231**, **234**, **253**, **279**, **281**, **283**, **285**, **288**, **289**, **299**, **315**, **317**, **319**, **321**, **324**, **325**, **326**, **329**, **330**, **331**, **332**, **341**) | **Open:** production default routing; parent JOIN plumb |
| Owner **LICENSE** | **DEFERRED** | Not next-agent priority |

---

## Waves A–D (residual summary)

| Area | Status | Handoff / register |
|---|---|---|
| Speculation | **PARTIAL (opt-in wired)** (**670**, **730**, **879**; default-off) | HANDOFF §5.9 |
| DAP / toolconv | **PARTIAL** | HANDOFF §3 |
| Wave C grants / bash AST | **PARTIAL** | HANDOFF §3 |
| §8 #11–#15 | **PARTIAL** (#252 poll closed) | `30-steal-list.md` §8 |
| MCP cursors | **PARTIAL** (**263–264**) | GOAL wave A–D |
| Memory | **PARTIAL** (**238/242**) | HANDOFF §3 |
| §8 #17–#18 / Wave F | **SKIP** | HANDOFF §6, GOAL SKIP |

---

## Wave 0 (honesty slice)

| Item | Status | Open / residual |
|---|---|---|
| RC-18 `SHIPPED_TO_HZ_MAP` | **TESTED** (**174b**, **418**, **439**–**454**) | **50 shipped** type names; **32/44** literal `hz.*`; **0** unmapped (payloads often reduced) |
| JSONL fsync default | **TESTED** (**174b**, **251**) | — |
| DeepSeek child prompt sections | **TESTED** (**174b**) | — |
| Full EffectHost + `hz.*` emission | **PARTIAL** (**220**, **348–350**) | Internal versioned `owner.*` transitions add direct Rust fencing/recovery proof only, NOT canonical `hz.*` additions or universal authority |
| Full R172 | **PARTIAL** (**284**, **289**, **292**, **322**) | Verify chain; nested stream; RC-7 depth |
| apply_patch / fs.edit kernel | **PARTIAL** | Repair **335–339**, **345**, **347** relative_indent + unique trim/anchored direct fs.edit behind flag; general merge/patch, first-hit score fuzz **313**, cross-file and universal routing OPEN |
| **338** attach / switchSession | **PARTIAL** | **343** same-process switchSession ledger reload shipped; cross-process owner identity and atomic fencing OPEN |
| Topic branch review | **DONE (committed)** | Rulings **343–510** on `audit-remediation` (`ddc8ef8`); no merge or release implied |
| Backlog waves 2–3 | **PARTIAL — TESTED** | E-1–E-4, F-1/F-3/F-4, G-1/G-4/G-6–G-8, H-4/H-5/H-7, I-4/I-5/I-7/I-8, J-2/J-4/J-5, B-5/B-7 (**485–510**); residuals per ruling |

---

## Verification / CI (audit residuals)

| Item | Notes |
|---|---|
| `ops/gates.sh` 9/9 | Green 2026-11-25 in WSL (Rust 350/350, TS 720+ test files); see `FULL-BACKLOG-2026-11-13.md` §Z for 2026-11-26 fresh-eyes release blockers |
| `sandbox_exec.rs` | Host-class WSL/Landlock — HANDOFF §0 |
| Live cache/provider benches | API keys — B-4 partial |

---

## Complete queue

**[`FULL-BACKLOG-2026-11-13.md`](FULL-BACKLOG-2026-11-13.md)** — §7 OPEN + §R full mirror + §8 + §E–§V. This file is wave summary only.

---

## Wave E — TUI

| Item | Status | Residual |
|---|---|---|
| Scrollback polish | **PARTIAL — TESTED** (**177**, **232**, **236**) | D* items; MRU palette |
| Reduced alt-screen chat | **PARTIAL — TESTED** (**193**–**317**, **300**, **342**) | Grok **R1–R12** open (**R2, R4, R9–R12**) |
| `cellbuffer` / `escape-writer` | **PARTIAL — TESTED** (**176**, **183**) | Every frame path |

---

## docs/30 §7 — open register (sample)

See **§5** of [`HANDOFF-BACKLOG-2026-11-13.md`](HANDOFF-BACKLOG-2026-11-13.md) for prioritized rows. Full register: `docs/30-steal-list.md` §7.

| ID | Status | Open |
|---|---|---|
| B-4 cache | **PARTIAL** | Live API cache-hit |
| B-5 prefix | **PARTIAL — TESTED** | rulings **470**, **482** `syncMessages` + main-loop `ProviderHistorySync`; StablePrefix / `auto` gate open |
| C-7/C-8/C-9 | **PARTIAL** | steer / tail re-exec / interjection |
| E-1–E-3, **E-5** | **E-1–E-3 SHIPPED / E-5 OPEN** | E-1 default-on (**513**), E-2 (**497**), E-3 (**498**); E-5 watch OPEN |
| little-coder TAKE pack | **OPEN** | `research/steal-little-coder-aider.md` |

---

## docs/30 §8 — steal wave (#1–#18)

| # | Status | Notes |
|---|---|---|
| 2 Egress / MITM | **PARTIAL — TESTED** | Production default still open |
| 7 Doom-loop / speculation | **PARTIAL** (speculation opt-in wired **670**/**730**/**879**; default-off) |
| 17–18 Foreign / collab | **SKIP** | Until spine |
| 1–16 | **PARTIAL** mix | See `docs/30` |

---

## SKIP list (ruling **252**)

Wave F + global SKIP unchanged — see `GOAL-PROGRESS.md` §Explicit non-wired.

---

## Doc hygiene (full index)

| Doc | Role |
|---|---|
| **`docs/AGENT-DOC-NAVIGATION.md`** | **Router** — mandatory read order, authority chain, `repo_take/` when/where, P0 code paths, post-slice checklist |
| `docs/FULL-BACKLOG-2026-11-13.md` | Consolidated execution queue, §Z release audit, P0 done bars |
| `docs/GOAL-PROGRESS.md` | Goal NOT COMPLETE; wave table; P0 residual prose |
| `docs/33-handoff.md` | Commands, env, invariants, §5 deferred backlog narrative |
| `docs/28-implementation-status.md` | Status ladder; §3 rulings (**983**); header counts historical |
| `docs/30-steal-list.md` | §7 register + §8 waves; §0.1.1 E-5/LC queue |
| `docs/MASTER-BACKLOG-ALL.md` | **This file** — wave residual matrix |
| `CURRENT_RUN.md` (repo root) | Historical snapshot + pointers to router |
| `docs/LICENSE-STATUS.md` | Root LICENSE owner decision (deferred) |
| `docs/research/README.md` | Research note index |
| `docs/research/upstream-pins.md` | 8 `repo-tour` pins + **gitignored `repo_take/`** (aider, little-coder) |
| `docs/research/steal-little-coder-aider.md` | TAKE/SKIP matrix before LC/aider code |
| `docs/00-index.md` | Design corpus TOC |
| `docs/13-tui.md` | TUI / Grok / R170 spec |
| `docs/11-authority-safety.md` | Egress / MITM threat model |

**After each shipped slice:** ruling in `28` §3 → GOAL-PROGRESS → MASTER footer if needed → FULL-BACKLOG §Z only if a P0 **done bar** fully met (see router §7.6).

---

*Last refreshed: 2026-12-12. Live rulings through **1264** in [`28-implementation-status.md`](28-implementation-status.md); stop-of-day [`STOP-OF-DAY-2026-11-20.md`](STOP-OF-DAY-2026-11-20.md); viability [`audit/competitive-viability-audit-2026-11-20.md`](audit/competitive-viability-audit-2026-11-20.md). This matrix body last bulk-refreshed 2026-11-16 (@ `ddc8ef8` era) — prefer FULL-BACKLOG / GOAL / `28` §3 over stale row text here. LICENSE **DEFERRED**. P0 done bars **not met** — goal **NOT COMPLETE**.*
