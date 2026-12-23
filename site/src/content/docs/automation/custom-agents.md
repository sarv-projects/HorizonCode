---
title: Custom Agents & Subagents
description: Scoped subagent profiles (explore, plan, code, review), parallel best_of_n execution, isolated context budgets, and reusable project skills.
---

HorizonCode separates primary interactive sessions from **scoped child subagents** so research, code review, and multi-candidate experiments never pollute your main conversation window or exceed their intended permissions.

## Built-in agent profiles

When delegating work via the `agent` tool, HorizonCode enforces strict capability profiles at the runtime and kernel boundary:

| Profile | Intended role | File writes | Shell execution | Typical use case |
| --- | --- | --- | --- | --- |
| `explore` | Fast read-only codebase researcher (`maxSteps: 12`) | Denied | Denied | Tracing call graphs, finding symbols, mapping modules (`read`, `grep`, `glob`, `repo_map`, `ast_search`, `lsp`) |
| `plan` | Architecture & implementation planner (`maxSteps: 12`) | Denied (read-only) | Denied | Designing multi-file refactors before applying edits |
| `code` | Scoped implementation worker (`maxSteps: 20`) | Allowed (within workspace) | Allowed (under active policy) | Implementing an isolated module or test suite (`write`, `edit`, `apply_patch`, `ast_edit`, `undo`, `shell`, `todo`) |
| `review` | Adversarial code reviewer (`maxSteps: 12`) | Denied | Denied | Auditing diffs for regressions, security flaws, and edge cases |
| `never` | Isolated `grep` / `glob`-only discovery | Denied | Denied | Fast file/pattern discovery with zero side effects and no inherited parent leases |

## Delegating tasks in practice

You can invoke subagents naturally from the prompt or combine them with `/mode plan`:

```text
Use an explore subagent to trace every caller of loadUserEnvFile across app/src and app/tests, then summarize the exact invariants before we edit anything.
```

```text
Run a review subagent against my staged git diff and flag any missing error handling or kernel policy edge cases.
```

Each child subagent receives:

- **Its own bounded context window** — Large file reads and search outputs stay inside the child session; only the concise final report returns to your main thread.
- **Inherited deny-first policies** — A child subagent can never escalate past the parent session's permission mode or `hzManagedPolicy` rules.
- **Tracked receipts** — Child tool invocations are linked to the parent session's audit trail.

## Parallel candidate search (`best_of_n`)

For tricky refactors or algorithmic bugs where multiple designs are viable, the `best_of_n` tool runs parallel candidate attempts in isolated scopes and selects the candidate that passes verification:

```text
Use best_of_n with 3 candidates to optimize the parser hot loop in src/parser.ts while keeping `bun test` green.
```

## Reusable project skills (`.hz/skills/`)

To give HorizonCode repeatable, domain-specific workflows without re-typing instructions every session, place Markdown skill definitions under `.hz/state/skills/<skill-name>/SKILL.md` (canonical, written by `/skill save`) or `.hz/skills/<skill-name>/SKILL.md`:

```markdown
---
name: release-checklist
description: Verify changelog, typecheck, kernel tests, and site build before tagging a release.
---

1. Run `bun --cwd app run typecheck` and `bun --cwd app run test`.
2. Verify `cargo test --locked --manifest-path kernel/Cargo.toml`.
3. Confirm `CHANGELOG.md` has an entry for the target version.
```

Invoke any project or user skill directly with `/<skill-name>` or `@skill:<name>` in the TUI (manage skills with `/skill list` or `/skill save <name> [description]`). Custom agent presets can also be defined as Markdown files under `~/.config/horizon/agents/*.md` and `.hz/state/agents/*.md` (enforcing `profile_ceiling_widens` so workspace presets cannot widen tool permissions or override `model`).
