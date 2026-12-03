# OpenCode (33 Packages / 27 Dialogs / 38 Server Handlers) vs. HorizonCode Parity Matrix

> Generated from full-repo inspection of `repo_take/opencode` (6,863 files / 1,330,415 lines across 33 packages) compared against HorizonCode (`app/src/*` + `kernel/src/*`).

## 1. TUI Dialogs (27 in OpenCode `packages/tui/src/component/`)

| OpenCode Dialog | HorizonCode Equivalent | Status | Next Action |
|---|---|---|---|
| `command-palette.tsx` (`Ctrl+P`) | `interactive-command-palette.ts` + `command-palette.ts` + `fullscreen-palette.ts` | Parity | Wire `Ctrl+P` directly in scrollback `interactive.ts` |
| `dialog-model.tsx` + `model-options.tsx` | `interactive-model-picker.ts` + `model-preferences.ts` (Wave 23 + 30) | Parity | Persistent `★` favorites (`Ctrl+F`), `Recent` list, `Ctrl+A` connect, auto-connect |
| `dialog-integration.tsx` | `onboarding-wizard.ts` (`/connect`, `/login`, `/auth`) + `Runtime.connectProvider()` | Parity | Masked API-key + OAuth + zero-restart live hot-swap |
| `dialog-variant.tsx` (`Ctrl+T`) | `variant-picker.ts` (`/effort`, `/variant`, `Ctrl+T` cycle) (Wave 26 + 30) | Parity | Wired in slash-registry & interactive TUI |
| `dialog-session-list.tsx` | `resume-picker.ts` (`/sessions`, `/resume`) | Partial | Add pin (`Ctrl+F`), delete-confirm (`Ctrl+D`), rename (`Ctrl+R`), all-projects toggle (`Ctrl+A`) |
| `dialog-session-rename.tsx` | `Runtime.renameSession()` (`/rename`) | Parity | Add modal trigger from session list |
| `dialog-theme-list.tsx` | `/theme` (`dark`/`light`/`auto`/`mono`) | Partial | Add live preview-on-move + revert-on-Esc modal |
| `dialog-stash.tsx` + `prompt/draft-stash.ts` | `prompt-stash.ts` (`/stash`, `/stash pop`, `/stash list`) (Wave 30) | Parity | Wired in slash-registry & interactive TUI |
| `dialog-workspace-file-changes.tsx` | `hunk-review.ts` (`/changes`, `/changes --review`, `/apply`, `/discard`) | Parity | Exceeds OpenCode with staged PLAN/ACT + receipts |
| `dialog-status.tsx` | `/status` + `status-line.ts` + `trust-spine-status.ts` | Exceeds | Includes trust kernel, EffectHost, egress, principal posture |
| `dialog-mcp.tsx` | `/mcp` + `tools/mcp.ts` | Partial | Add interactive Space-to-toggle MCP server modal |
| `dialog-skill.tsx` | `/skill` + `skills/` | Parity | Add fuzzy skill picker modal |
| `dialog-agent.tsx` | `agent` tool profiles (`explore`, `never`, etc.) | Partial | Add `/agent` interactive profile picker |
| `dialog-config.tsx` | `hzcode config check` + `config.ts` | Partial | Add in-TUI `/config` viewer/editor modal |
| `dialog-shell-output.tsx` | `shell_bg` / `interactive_exec` | Partial | Add expandable shell output viewer modal |
| `dialog-image-preview.tsx` | `/image` + `@file.png` multimodal input (`multimodal.ts`) | Partial | Add Kitty/SIXEL terminal preview |
| `dialog-usage.tsx` | `/tokens`, `/stats`, `/context` | Parity | Add spend/token breakdown modal |
| `dialog-error-details.tsx` | `receipt-inspector.ts` + `unknown-inspector.ts` | Exceeds | Full receipt chain + unknown effect inspector |
| `dialog-workspaces.tsx` + `dialog-worktree-name.tsx` | `worktree-slash.ts` (`/worktree`) | Parity | Add interactive worktree switcher modal |
| `dialog-debug.tsx` | `hzcode doctor` + `/reconcile` | Exceeds | 75 hermetic doctor checks + reconcile |
| `dialog-open.tsx`, `dialog-pair.tsx`, `dialog-update.tsx`, `dialog-highlights.tsx`, `dialog-experiments.tsx`, `dialog-go-upsell.tsx`, `dialog-model-free.tsx` | N/A or daemon/release-gated | Deferred | Remote pairing (`dialog-pair`), auto-updater (`dialog-update`) after v1.0 release |

## 2. Prompt & Autocomplete (`packages/tui/src/component/prompt/`)

| OpenCode Feature | HorizonCode Status |
|---|---|
| Live `/` fuzzy command popup with `┃` rail & descriptions | **Shipped** (`completion.ts` `formatLiveCompletionPopup` + `_ttyWrite` interceptor) |
| Exclusive `↑`/`↓`/`Tab`/`Enter`/`Esc` ownership while popup open | **Shipped** (Wave 30 `_ttyWrite` + `pendingDropdownCommand`) |
| `@file` workspace path completion | **Shipped** (`completion.ts`) |
| Multi-line bracketed paste folding | **Shipped** (`paste.ts`) |
| Prompt draft stash across sessions | **Shipped** (`prompt-stash.ts`, Wave 30) |
| Full multi-line `TextareaRenderable` with extmarks | **Partial** (present in `fullscreen-line-editor.ts`; scrollback uses single-line `readline`) |

## 3. Server & Multi-Client (`packages/server/src/handlers/`, 38 handlers)

| OpenCode Subsystem | HorizonCode Status |
|---|---|
| HTTP/WS Daemon (`server.ts`, `session.ts`, `message.ts`, `model.ts`, `event.ts`) | **Shipped (core)** in Wave 29 (`app/src/core/daemon-server.ts` + `hzcode daemon`) |
| `persistent-pty.ts`, `pty-socket.ts`, `vcs.ts`, `fs.ts`, `permission.ts`, `mcp.ts`, `skill.ts`, `usage.ts`, `worktree.ts`, `websearch.ts`, `schedule.ts`, `voice.ts` | **Queued (Wave 31+)** — expand `daemon-server.ts` routes so TUI, Web viewer, and VS Code extension share every handler |

## 4. Packages Unique to OpenCode vs. Unique to HorizonCode
- **OpenCode has, HorizonCode does not yet have**: Desktop Electron/Tauri shell (`packages/desktop`), VS Code extension (`sdks/vscode`), full SolidJS OpenTUI reactive layout engine (`packages/tui` + `packages/ui`), plugin marketplace browser (`packages/plugin-browser`).
- **HorizonCode has, OpenCode does not have**: Rust trust kernel (`hz-kernel`) with SHA-256 chained event log & v2 receipts, Ed25519 human approval signing, default-on EffectHost (`eh:require`) with R170 cross-process SQLite/OwnerLog barrier, single-spec Rust↔TS parity fixture, native Rust `fs.glob`/`fs.grep`/`fs.edit_ladder`/`repo.map` RPCs, Linux Landlock + Win32 Job Object/Restricted Token `hz-sandbox-exec`, and offline `hzcode share` / `hzcode web` receipt/diff viewer.
