# Full Repository Re-Audit and Repair Implementation Plan

> For agentic workers: REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking. Review agents remain read-only; integration edits are centralized to protect pre-existing work.

**Goal:** Re-read every tracked HorizonCode file and relevant untracked project file, cross-check behavior against tests and current rulings, repair confirmed defects test-first, and update affected documentation without losing existing user changes.

**Architecture:** Maintain a file-level coverage ledger and bounded review batches; assign independent read-only agents to source modules, TUI/UX and performance, docs/contracts, and finding cross-checks. Centralize severity decisions and all edits; make one independently tested fix at a time, with its relevant documentation updated in the same change.

**Tech Stack:** TypeScript/Bun and Rust/Cargo; Markdown, JSON, YAML, shell scripts; existing Bun tests and repository gates. No new runtime dependencies.

**Spec:** User request in this conversation; AGENTS.md; docs/28-implementation-status.md §3 (rulings through 996); existing file inventory in docs/AUDIT-COVERAGE.md.

## Global Constraints

- Preserve the pre-existing modified files AUDIT.md, README.md, SECURITY.md, docs/03-hld.md, docs/04-lld.md, and untracked docs/AUDIT-COVERAGE.md; no broad overwrite or reset.
- Treat code, tests, and docs/28-implementation-status.md §3 as authoritative over stale design prose; record design-only versus shipped behavior precisely.
- Never claim shell-net egress is enforced, that the product is released, or that a partial P0 bar is closed.
- Audit every tracked path and relevant untracked project text file; explicitly list excluded ignored dependencies, vendor snapshots, generated build outputs, local caches/secrets, and Git internals. Do not read secret values.
- Review in batches of at most 25 review units and 5,000 LOC; split files over 5,000 lines into bounded offsets. A file is “full review” only after line-by-line read and cross-check.
- No install, publish, push, destructive cleanup, or unapproved live external action. Do not run documented git checkout -- bun.lock cleanup advice.
- Every behavior change requires a regression test observed failing before implementation, then passing after; update affected docs/status/backlog in the same patch where required by AGENTS.md.
- Do not commit unless the user asks; do not change dependency versions or frozen contracts casually.

## Review Focus

Trust and permission-layer provenance; untrusted model/system-prompt data; filesystem/symlink containment and state durability; process ownership/sandbox reporting; protocol framing/cancellation; resource and token budgets; concurrency/idempotency; TUI cell width, wrapping, accessibility and responsiveness; documentation/schema/event/API drift; test portability and package/install qualification.

## Tasks

### Task 1: Re-establish and record the audit universe

- [ ] Reconfirm HEAD and exact worktree status before each write batch.
- [ ] Re-read all six pre-existing dirty/untracked audit-related files; record their current counts and preserve their existing content.
- [ ] Verify the 1,610 tracked-path register against git ls-files; include relevant untracked project files and record ignored-tree exclusions.
- [ ] Reconcile the coverage header and row categories before marking any file reviewed; distinguish prior review from this fresh re-audit.

**Acceptance:** Exact tracked path set accounted for; exclusions named; no pre-existing content lost.

### Task 2: Perform the fresh line-by-line module audit

- [ ] Partition source, tests, docs, schemas, configuration, packaging, and operations into bounded batches (at most 25 review units and 5,000 LOC); split files over 5,000 lines into bounded offsets.
- [ ] Re-read each file from first line to last; pair implementation with relevant tests and callers; record reviewed paths, findings, test gaps, and remaining files after every batch.
- [ ] Use the coverage lead and parallel read-only agents for module, TUI/UX, performance, and documentation/contracts review; agents must state partial reads explicitly.
- [ ] Re-read large files in numbered chunks; do not infer full coverage from grep, inventory, a prior report, or test names.

**Acceptance:** Each tracked path has a fresh status of full, partial, or pending; no module is declared complete while any row is partial/pending.

### Task 3: Cross-analyze and validate findings

- [ ] Trace each candidate through callers, trust boundaries, persistence, platforms, and current ruling(s).
- [ ] Classify findings as confirmed, conditional, refuted, or documentation-only; state prerequisites and impact without overstating reachability.
- [ ] For code defects, create the minimal regression test and verify the expected failure before changing production code.
- [ ] For docs, cite the exact current implementation/test/ruling and separate target design from code-present, wired, tested, verified, and released states.

**Acceptance:** Every proposed fix has a verified root cause, exact source/test locations, and a bounded implementation scope.

### Task 4: Implement confirmed repairs and documentation corrections

- [ ] Split independent defects into small, separately testable fix tasks after the audit establishes their full scope.
- [ ] Implement one fix at a time with TDD; run focused tests and typecheck; inspect the diff immediately.
- [ ] Update the relevant status ruling, goal/backlog row, handoff, README/security/HLD/LLD/event/API/schema documentation as applicable, without deleting unrelated pre-existing edits.
- [ ] If a security-sensitive or architectural change lacks a clear current ruling, stop and ask the user instead of guessing.

**Acceptance:** Each change has a regression test, documented rationale, and no unrelated formatting/refactor churn.

### Task 5: Verify the complete result and reconcile coverage

- [ ] Run targeted tests, bun run typecheck, full application tests, Rust tests, and repository gates where safe and feasible; record exact commands, platform, counts, skips, failures, and any killed/stalled job.
- [ ] Reconcile every finding against tests and the final diff; run an independent final cross-review.
- [ ] Update the coverage register and audit report with current path/line counts, fresh review status, verified findings/fixes, exclusions, and open limitations.
- [ ] Recheck git status and all pre-existing changes; report new edits separately and leave all unrequested commits/pushes undone.

**Acceptance:** Coverage claims match the register; verification evidence is current; remaining gaps are explicit. Audit completion is not claimed while any in-scope path remains partial or pending.

## Review Rulings

- **Platform scope:** Audit all platform-specific code paths and package declarations for Windows, Linux, and macOS; run executable verification only on the current Windows host and report unrun-platform evidence as unverified. This honors the request for the whole codebase; the cost if an OS is not a supported target is extra source review, not a false verification claim.
- **Repair boundary:** Fix every confirmed defect whose minimal repair follows existing contracts/rulings and can be covered by a bounded regression test. For changes that alter authority policy or require a new architecture decision, prepare a separate scoped plan and do not guess; report the unresolved decision. This honors “fix errors” while keeping security posture reviewable.
- **Execution:** The user's direct instruction authorizes the reaudit and repairs in the current checkout. Continue read-only coverage while the plan is reviewed; no commit, push, release, or publication is authorized.

## Current Baseline Evidence (not a completion claim)

- HEAD: c9635d71b891e62b70a4e5035dc29e201bf36c9a; tracked inventory: 1,610 paths. Coverage coordinator's current line-count pass: 384,593 lines across tracked paths and 1,708 lines across two non-ignored untracked text files (coverage register 1,618; this plan 90), for 1,612 paths / 386,301 lines total. The old register snapshot total (384,348; AUDIT.md row 199) is stale, not the HEAD baseline; current AUDIT.md is 444 lines.
- Pre-existing dirty paths: five modified tracked docs/reports plus untracked docs/AUDIT-COVERAGE.md; this plan is newly created and untracked.
- Previous targeted Windows tests: bun run typecheck passed; focused test batches exposed cross-platform path expectations and shell stdout capture failures. Root-cause reproduction: Bun.spawn with detached:true and piped stdio loses stdout/stderr from this host’s C:\Windows\System32\bash.exe (WSL launcher), while the same spawn with detached:false captures output; app/src/tools/shell.ts requests detached:true. This is not fixed, and any repair must preserve safe process-tree cleanup. The Windows Rust suite was stopped after no output for multiple intervals; no pass/fail conclusion is claimed.
- Re-audit findings already under independent verification include workspace-config widening of permission/autonomy, Windows shell output capture, symlink boundaries, protocol/concurrency/resource limits, kernel/sandbox claims, package readiness, and stale status/event/API documentation. These remain candidates until cross-checked.

## Execution Choice

Review agents are read-only and work in parallel. The main agent will integrate and edit in the current checkout because the user’s existing uncommitted audit work must be preserved; no worktree, commit, push, release, or publication is part of this task. Create separate implementation plans for any independent repair set that requires an architectural choice.
