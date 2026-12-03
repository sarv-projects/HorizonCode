# HorizonCode Upgrade Blueprint — Deep Study of OpenCode, Codex (`codex-rs`) & Oh-My-Pi

> Synthesized directly from the full file-by-file, line-by-line technical studies in:
> - `research/deep-study-opencode.md` (`repo_take/opencode`: `packages/*`, `sdks/vscode`, `specs/v2`)
> - `research/deep-study-codex.md` (`repo_take/codex/codex-rs`: all ~115 Rust crates)
> - `research/deep-study-oh-my-pi.md` (`repo_take/oh-my-pi`: `crates/*`, `packages/*`, `docs/*`)

---

## 1. How Real Daily-Driver Agents Handle Auth, Provider Connection & Model Switching (Inside the TUI)

### OpenCode (`repo_take/opencode`)
- **In-TUI Connect Modal (`packages/tui/src/component/dialog-integration.tsx`, 1,330 L):**
  - `DialogIntegration` lists all integrations sorted by `INTEGRATION_PRIORITY`, showing active `connectionSummary()` (credential label or `$ENV_VAR`).
  - `connectMethods(integration)` exposes **every non-env method** (`type: "key"` masked API-key input form, `type: "oauth"` PKCE/device code with auto-clipboard copy for `OAUTH_CODE`, `type: "command"`).
  - Never forces the user to exit the TUI or run CLI flags. Submitting a key posts directly to `packages/server/src/handlers/integration.ts` (`IntegrationHandler`) and invokes `onConnected(providerID)`.
- **In-TUI Model Picker (`packages/tui/src/component/dialog-model.tsx`, 229 L; `model-options.tsx`, 122 L):**
  - `DialogModel` groups **Favorites** (`FavoriteMarker`), **Recent**, and connected providers, with `fuzzysort` live filtering and `DialogVariant` for reasoning effort.
  - Pressing the connect hotkey inside `DialogModel` replaces the dialog with `<DialogIntegration onConnected={(providerID) => dialog.replace(() => <DialogModel providerID={providerID} />)} />` — seamless connect → pick model → chat in one flow.
- **CLI Auth Parity (`packages/cli/src/commands/handlers/auth/{login,form,shared,account,switch,list,logout}.ts`):**
  - `loginChoices()` + `answerForm()` + `oauthLogin()` support BOTH API-key forms and OAuth PKCE/device flows for ANY provider id via the same `IntegrationHandler` contract.

### Codex (`repo_take/codex/codex-rs/login/src/lib.rs`)
- Unified `AuthManager` supporting `login_with_api_key`, `login_with_access_token`, `login_with_bedrock_api_key`, `run_login_server` (PKCE loopback), `run_device_code_login`, `AuthKeyringBackendKind` (OS keyring or `auth.json`), `UnauthorizedRecovery` (transparent 401 refresh), and `logout_with_revoke`.

### What HorizonCode Must Upgrade Here
1. **In-TUI `/connect` (and `/login`, `/auth`) Modal:** Let users pick any provider (NVIDIA, OpenAI, Anthropic, Google, OpenRouter, Groq, xAI, DeepSeek, Ollama), enter an API key in a masked TUI prompt OR run OAuth, save to `0600` user store, hot-swap `runtime.provider` live, and jump straight into the `/model` picker filtered to that provider.
2. **CLI `hzcode login <provider>` Parity:** Remove the OAuth-only gate in `app/src/main.ts:1343`; if `<provider>` has no `oauth` block (e.g., `nvidia`), prompt for the API key interactively instead of throwing `unknown provider id`.

---

## 2. TUI Architecture & Frame Rendering

### OpenCode (`packages/tui/src/component/`)
- Full declarative dialog stack (`useDialog()`): `CommandPaletteDialog`, `DialogIntegration`, `DialogModel`, `DialogSessionList`, `DialogSessionRename`, `DialogConfig`, `DialogAgent`, `DialogMcp`, `DialogSkill`, `DialogThemeList`, `DialogWorkspaces`, `DialogWorkspaceFileChanges`, `DialogStatus`, `DialogShellOutput`, `DialogImagePreview`, `DialogUsage`, `DialogErrorDetails`, `DialogPair`, `DialogStash`, `DialogUpdate`, `DialogVariant`.
- Unified keybind schema (`packages/tui/src/config/v1/keybind.ts`, 464 L) with leader key (`LeaderDefault`) and user overrides.

### Oh-My-Pi (`packages/tui/src/tui.ts`, `docs/tui-core-renderer.md`)
- **Explicit History vs. Viewport Split (`TerminalFramePlan`):**
  - `history?: { id: number; rows: readonly string[]; kind?: "append" | "replay" }` (monotonic ack'd scrollback emission).
  - `viewport: readonly string[]` (mutable bottom chrome/composer/streaming tail, diff-painted only on changed lines).
  - On terminals ignoring DEC Mode 2026 (e.g., Terminal.app), uses DL/IL row shifting instead of repainting through moved lines.
  - Native inline image rendering (`kitty-graphics.ts` + SIXEL via `pi-natives`).

### HorizonCode Upgrade Path
- Adopt `TerminalFramePlan` monotonic history-batch acknowledgement in `app/src/tui/live.ts` & `fullscreen-chat.ts` to eliminate residual spinner/echo flicker.
- Unify all modals (`model`, `connect`, `sessions`, `palette`, `changes`, `config`) behind one composable TUI dialog stack.

---

## 3. Native Rust Offload & Startup Latency

### Oh-My-Pi (`crates/pi-*`, `packages/natives/`, `docs/natives-architecture.md`)
- Uses **napi-rs** (`crates/pi-natives/src/lib.rs`) with lazy sub-entrypoints (`desktop`, `clipboard`, `path`, `vcs`), x86-64-v3 `modern`/`baseline` auto-detection, and zstd-embedded `.node` extraction for `bun build --compile` single binaries.
- Dedicated Rust crates: `pi-ast` (tree-sitter AST), `pi-diff`, `pi-edit`, `pi-shell` (PTY), `pi-vcs` (in-process Git/JJ), `pi-vfs`, `pi-walker` (fast ignore-aware walk), `pi-iso` (isolation).

### Codex (`codex-rs/`)
- Pure Rust end-to-end (`tui`, `core`, `file-search`, `apply-patch`, `code-mode*`, `exec-server`, `app-server`, `network-proxy`, `linux-sandbox`, `windows-sandbox-rs`, `realtime-webrtc`) — sub-50ms startup and zero JS GC pauses.

### HorizonCode Upgrade Path
- Today HorizonCode offloads `fs.glob`, `fs.grep`, and `fs.edit_ladder` to `hz-kernel` over NDJSON RPC.
- Next leap: (1) compile `hzcode` via `bun build --compile` + lazy-load `doctor.ts` and tool modules to cut interactive boot from ~1.7–5.0s down to **<250ms**; (2) add optional N-API `.node` bindings (or persistent Unix-socket `hz-kernel` daemon) for zero-spawn `tree-sitter` AST + `repo_map` + `shell-scan`.

---

## 4. Client-Server Split & OS Sandboxing

- **OpenCode (`packages/server/src/routes.ts` + `packages/client/` + `sdks/vscode/`):** Single HTTP/WS API (`createRoutes` / `createEmbeddedRoutes`) serving TUI, Web App, Desktop, and VS Code extension simultaneously.
- **Codex (`codex-rs/app-server*` + `codex-rs/windows-sandbox-rs/`):**
  - `app-server-protocol` + `app-server-daemon` decouples the agent engine from any UI client.
  - `windows-sandbox-rs` implements real Windows isolation via `acl` + `deny_read_acl` + `cap` (capability SIDs) + `dpapi` + `desktop` + `WindowsSandboxProvisioningSettings` loopback proxy ports — the exact blueprint for upgrading HorizonCode's Windows `hz-sandbox-exec` beyond its current Win32 Job Object confinement.
