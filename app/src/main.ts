/**
 * HorizonCode — entry point.
 *
 * Chat first: with no arguments this opens a conversation. Flags are optional
 * conveniences; anything they can do, the human can also just ask for in words.
 *
 *   stdin is a TTY   -> the chat bar (tui/interactive.ts)
 *   stdin is a pipe  -> plain streamed text, one message per stdin line
 *
 * The runtime comes from ./core (app/src/core), which is built against
 * ./contracts.ts and may expose optional extras; every extra is feature-detected.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  applyLoopbackNoProxy,
  flushStreamsAndExit,
  installSignalAndExitHandlers,
  trackTeardown,
  watchStdinClose,
} from "./core/cli-hygiene";

// Keep loopback requests off any proxy before any runtime or HTTP client initializes.
applyLoopbackNoProxy();

import type { ProviderFailureCode, RunBudget, Runtime, RuntimeOptions } from "./contracts";
import { newId } from "./contracts";
import * as core from "./core";
import type { PermissionMode } from "./core/permission-mode";
import { describeMode, parsePermissionMode, permissionModeError } from "./core/permission-mode";
import { liveStdin } from "./core/stdin-live";
import { guardEffectivelyAllows } from "./core/guard-g1-wire";
import { withEffectR170BunMutationFenceSyncForStateFile } from "./core/effect-r170-bun-mutation-fence";
import { createRuntime } from "./core/index";
import { needsOnboarding, onboardingNoticeLines } from "./tui/interactive";
import { hasSeenOnboarding, markOnboardingSeen } from "./core/onboarding-state";
import {
  PRINT_FORMATS,
  createApprovalUi,
  installApprovalHandler,
  installAskUserHandler,
  runFullscreenExperimentalChat,
  runHeadless,
  runInteractive,
  runPrint,
} from "./tui";
import { checkKeymapOverrides, defaultKeymap, keybindCheckPublication } from "./tui/keymap";
import { consumeTuiHandoff, tuiRelaunchPublication } from "./tui/handoff";
import { isFullscreenChatMode, resolveTuiScreenMode, type TuiScreenMode } from "./tui/screen-mode";
import type { PrintFormat } from "./tui";
import { errorMessage } from "./tui/style";
import {
  allCatalogModelIds,
  filterModelIds,
  formatDidYouMean,
  isKnownModel,
  modelIdsForProvider,
  suggestModelIds,
} from "./core/catalog/model-suggest";
import {
  augmentConfigWithTrustedWorkspace,
  checkConfigFile,
  defaultConfigPath,
  loadConfig,
  loadUserEnvFile,
  configCheckPublication,
  renderConfigCheck,
} from "./core/config";
import {
  appendAnalyticsEvent,
  applyAnalyticsLogCliFlag,
} from "./core/analytics-log";
import {
  REVIEW_FORK_WORKER_SUBCOMMAND,
  decodeReviewForkWorkerJob,
  runReviewForkWorker,
} from "./core/review";
import { scrubEnv } from "./tools/helpers";
import { admitSpendLedgerWrite, SpendLedger } from "./core/spend-ledger";
import { makeProvider } from "./core/providers";
import type { AttributionCell, CommitAttribution } from "./core/commit-attribution";
import { windowForModel } from "./core/output-budget";
import { resolveCommandForMessage } from "./core/commands";
import { validateWorktreeName } from "./core/worktree";
import { resolveWorktreeAcquire, worktreePoolMaxFromEnv } from "./core/worktree-pool";
import {
  catalogCachePath,
  catalogWindow,
  CATALOG_PATH,
  DEFAULT_CATALOG_SOURCE,
  fetchLiveCatalog,
  loadCatalog,
  readCatalogCache,
  summarizeCatalogDiff,
  modelsListPublication,
  modelsRefreshPublication,
  writeCatalogCache,
  writeCatalogCacheViaKernel,
} from "./core/catalog/catalog";
import { triggerBootCatalogRefresh } from "./core/catalog/catalog-poll";
import { KernelClient } from "./core/kernel";
import {
  effectReconcileExitCode,
  effectReconcilePublication,
  renderEffectReconcile,
} from "./core/effect-cli";
import { loadTaskBoard } from "./core/task-board";
import { stateRoot } from "./core/paths";
import {
  effectHostKernelMode,
  tryKernelWriteRoute,
} from "./core/effect-kernel-mutation-route";
import { effectHostUiCliMutationRefusal } from "./core/effect-host-posture";

function loadPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim() !== "") {
      return parsed.version.trim();
    }
  } catch {
    /* fallback to default */
  }
  return "0.1.0";
}

export const VERSION = loadPackageVersion();

const HELP = [
  "hzcode \u2014 chat with a coding assistant in your terminal",
  "",
  "  hzcode [message]     start chatting (optionally with an opening message)",
  "  hzcode run <prompt>  run one non-interactive prompt (alias for -p)",
  "  hzcode login <provider>  authenticate a provider (also: hzcode logout, hzcode auth)",
  "  hzcode models refresh    refresh provider model catalog cache (models.dev)",
  "  hzcode mcp list          list configured MCP servers (user + trusted workspace)",
  "  hzcode tasks         list or manage tracked tasks",
  "  hzcode daemon [--port <n>] [--host <addr>]  start local HTTP/WS daemon server",
  "  hzcode serve         run the single-attach server (NDJSON JSON-RPC on stdio)",
  "  hzcode acp           ACP v2 agent on stdio (Zed/JetBrains/VS Code/Neovim hosts)",
  "  hzcode h2h [--live] [--tasks N]  head-to-head bench scaffold (dry-run default)",
  "  hzcode verify-artifact --goal <text> [--plan ...] [--diff ...] [--test ...] [--browser-url <url>]",
  "  hzcode config check  report unknown and rejected keys in the config file",
  "  hzcode keybind check  validate optional keybind overrides JSON (docs/33 §5.19)",
  "  hzcode commit        write a commit message for the staged diff and commit it through the guard (--preview, --receipt)",
  "  hzcode suggest       print one shell command for a task (never executes it)",
  "  hzcode doctor        diagnose this install (OK/WARN/FAIL + a fix per problem; --json, --fix <check>, --workspace <path>)",
  "  hzcode session list  list sessions in a workspace",
  "  hzcode session fork <id> [--at n]  fork a session transcript (no chat)",
  "  hzcode session export <id> [-o path]  portable .hzs archive (export only; no import)",
  "  hzcode session verify <id>  receipt chain + reconcile probe (read-only; exit 3 on failure)",
  "  hzcode effect reconcile [--session <id>] [--probe]  observe-only reconcile report (no writes)",
  "  hzcode receipt show <id>            read-only receipt inspector + local chain verify (R172 reduced)",
  "  hzcode web [--port <n>] [--workspace <path>]  local read-only receipt/diff/timeline web viewer (127.0.0.1)",
  "  hzcode share [sessionId] [--out <file>] [--workspace <path>]  export offline shareable dark-mode HTML replay",
  "  --worktree <name>    create a git worktree beside the repo and start there (not OS sandbox)",
  "  --workspace <path>   folder to work in (default: the current folder)",
  "  --provider <name>    provider override (e.g. openai, anthropic, gemini, ollama)",
  "  --model <name>       model to use           --continue   resume the last session",
  "  --resume [id]        resume the last session, or a specific session by ID/prefix (--session <id>)",
  "  --restore [path]     resume the conversation from a Markdown transcript (default: <state>/transcripts/<session>.md)",
  "  --list-models [sub]  list known model ids (optional substring filter)",
  "  --show-prompts       dump the rendered provider request and exit (no API)",
  "  --show-repo-map      dump the repo_map render and exit (no API)",
  "  --analytics-log [path]  opt-in local NDJSON analytics under state (no network)",
  "  --review-fork           opt-in detached post-turn review fork (needs HZ_SPEND_LIMIT_USD; no network claim)",
  "  --version            print the version",
  "  -p, --print [text]   one non-interactive turn, print the answer (prompt from stdin if no text)",
  "  --output-format <f>  with -p: text (default) | json | stream-json",
  "  --permission-mode <m>  default | plan | accept-edits | full-auto | read-only | bypass-permissions (/mode in chat)",
  "  --dangerously-skip-permissions  alias for --permission-mode bypass-permissions (kernel hard denies stay enforced)",
  "  --allow-untrusted    explicit dev opt-in: keep write/execution tools when the Rust kernel is absent or unverified (default: read-only)",
  "  --max-steps <n>      cap model steps per turn (0 = unlimited)",
  "  --max-tokens <n>     cap tokens per turn    --max-wall-ms <n>  cap wall clock per turn",
  "  --minimal, --scrollback  lightweight scrollback TUI (instead of default full-canvas Studio TUI)",
  "  --studio             explicitly select the default full-canvas Studio TUI",
  "  --fullscreen         reduced alt-screen chat",
  "  --tui-mode <m>       studio (default) | scrollback | minimal | fullscreen",
].join("\n");

export interface CliOptions {
  workspace: string;
  provider?: string;
  model?: string;
  continueSession: boolean;
  /** Optional explicit session ID or prefix passed via `--resume <id>` / `--session <id>`. */
  sessionId?: string;
  mock: boolean;
  help: boolean;
  version: boolean;
  initialMessage?: string;
  /** -p / --print: one non-interactive turn */
  print: boolean;
  printText?: string;
  outputFormat?: PrintFormat;
  budget?: RunBudget;
  permissionMode?: PermissionMode;
  /** Explicit dev opt-in: keep writes/execution when the kernel is untrusted. */
  allowUntrusted: boolean;
  worktree?: string;
  tuiScreenMode?: TuiScreenMode;
  studio?: boolean;
  listModels: boolean;
  listModelsFilter?: string;
  showPrompts: boolean;
  showRepoMap: boolean;
  /** G-1: opt into detached post-turn review-fork scheduling. */
  reviewFork: boolean;
  /** false = unset; true = default state path; string = explicit path */
  analyticsLog?: boolean | string;
  /** false = unset; true = default transcript path; string = explicit path */
  restoreFromTranscript?: boolean | string;
  errors: string[];
}

function cliConfig(workspace: string, opts: CliOptions): ReturnType<typeof loadConfig> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (opts.provider !== undefined) env.HZ_PROVIDER = opts.provider;
  if (opts.mock) {
    env.HZ_PROVIDER = "mock";
    if (opts.model === undefined) delete env.HZ_MODEL;
  }
  if (opts.model !== undefined) env.HZ_MODEL = opts.model;
  const home = typeof env.HOME === "string" && env.HOME !== "" ? env.HOME : os.homedir();
  return augmentConfigWithTrustedWorkspace(loadConfig(env, defaultConfigPath(home), workspace), workspace, env, home, () => {});
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    workspace: process.cwd(),
    continueSession: false,
    mock: false,
    help: false,
    version: false,
    print: false,
    listModels: false,
    showPrompts: false,
    showRepoMap: false,
    reviewFork: false,
    allowUntrusted: false,
    errors: [],
  };
  const rest: string[] = [];
  let positionalOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? "");
    if (positionalOnly) {
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "") continue;

    let name = arg;
    let inline: string | undefined;
    if (arg.startsWith("--") && arg.includes("=")) {
      const at = arg.indexOf("=");
      name = arg.slice(0, at);
      inline = arg.slice(at + 1);
    }
    const nextValue = (): string | undefined => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || String(next).startsWith("--")) return undefined;
      i += 1;
      return String(next);
    };

    switch (name) {
      case "--help":
      case "-h":
        opts.help = true;
        break;
      case "--version":
      case "-v":
        opts.version = true;
        break;
      case "--continue":
        opts.continueSession = true;
        break;
      case "--resume": {
        opts.continueSession = true;
        if (inline !== undefined && inline.trim() !== "") {
          opts.sessionId = inline.trim();
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !String(next).startsWith("-") && /^[0-9a-f-]{4,}$/i.test(String(next))) {
            i += 1;
            opts.sessionId = String(next);
          }
        }
        break;
      }
      case "--session": {
        const value = nextValue();
        if (value === undefined || value.trim() === "") {
          opts.errors.push("--session requires a session id or prefix");
        } else {
          opts.sessionId = value.trim();
          opts.continueSession = true;
        }
        break;
      }
      case "--restore": {
        // Optional path: bare flag → default state transcript; next token if
        // it is not another flag. Distinct from --continue/--resume (which
        // resume the durable SQLite session store).
        if (inline !== undefined) opts.restoreFromTranscript = inline;
        else {
          const next = argv[i + 1];
          if (next !== undefined && !String(next).startsWith("-")) {
            i += 1;
            opts.restoreFromTranscript = String(next);
          } else {
            opts.restoreFromTranscript = true;
          }
        }
        break;
      }
      case "--print":
      case "-p": {
        opts.print = true;
        // the text is optional: `-p` alone reads the prompt from stdin
        if (inline !== undefined) opts.printText = inline;
        else {
          const next = argv[i + 1];
          if (next !== undefined && !String(next).startsWith("-")) {
            i += 1;
            opts.printText = String(next);
          }
        }
        break;
      }
      case "--output-format": {
        const value = nextValue();
        if (value !== undefined && (PRINT_FORMATS as readonly string[]).includes(value)) opts.outputFormat = value as PrintFormat;
        else opts.errors.push("--output-format needs text, json or stream-json");
        break;
      }
      case "--permission-mode": {
        const value = nextValue();
        const mode = parsePermissionMode(value);
        if (mode !== undefined) opts.permissionMode = mode;
        else opts.errors.push(`--permission-mode: ${permissionModeError(value)}`);
        break;
      }
      case "--dangerously-skip-permissions":
        opts.permissionMode = "bypass-permissions";
        break;
      case "--allow-untrusted":
        opts.allowUntrusted = true;
        break;
      case "--mock":
        if (process.env.HZ_ALLOW_MOCK_PROVIDER === "1") opts.mock = true;
        else {
          opts.errors.push(
            "--mock is disabled for normal use; set HZ_PROVIDER and credentials (tests/gates: HZ_ALLOW_MOCK_PROVIDER=1)",
          );
        }
        break;
      case "--show-prompts":
        opts.showPrompts = true;
        break;
      case "--show-repo-map":
        opts.showRepoMap = true;
        break;
      case "--review-fork":
        opts.reviewFork = true;
        break;
      case "--analytics-log": {
        // Optional path: bare flag → default under state; next token if not a flag.
        if (inline !== undefined) opts.analyticsLog = inline;
        else {
          const next = argv[i + 1];
          if (next !== undefined && !String(next).startsWith("-")) {
            i += 1;
            opts.analyticsLog = String(next);
          } else {
            opts.analyticsLog = true;
          }
        }
        break;
      }
      case "--list-models": {
        opts.listModels = true;
        if (inline !== undefined) opts.listModelsFilter = inline;
        else {
          const next = argv[i + 1];
          if (next !== undefined && !String(next).startsWith("-")) {
            i += 1;
            opts.listModelsFilter = String(next);
          }
        }
        break;
      }
      case "--minimal":
      case "--scrollback":
        opts.studio = false;
        opts.tuiScreenMode = "scrollback";
        break;
      case "--fullscreen":
        opts.studio = false;
        opts.tuiScreenMode = "fullscreen";
        break;
      case "--tui-mode": {
        const value = nextValue();
        if (value === undefined || value.trim() === "") {
          opts.errors.push("--tui-mode needs studio, scrollback, minimal, fullscreen, or fullscreen-experimental");
          break;
        }
        const key = value.trim().toLowerCase();
        if (key === "scrollback" || key === "minimal") {
          opts.studio = false;
          opts.tuiScreenMode = "scrollback";
        } else if (key === "fullscreen-experimental" || key === "fullscreen_experimental") {
          opts.studio = false;
          opts.tuiScreenMode = "fullscreen-experimental";
        } else if (key === "fullscreen" || key === "full" || key === "alt") {
          opts.studio = false;
          opts.tuiScreenMode = "fullscreen";
        } else if (key === "studio" || key === "default") {
          opts.studio = true;
          opts.tuiScreenMode = "scrollback";
        } else {
          opts.errors.push("--tui-mode needs studio, scrollback, minimal, fullscreen, or fullscreen-experimental");
        }
        break;
      }
      case "--worktree": {
        const value = nextValue();
        if (value === undefined || value === "") opts.errors.push("--worktree needs a name");
        else opts.worktree = value;
        break;
      }
      case "--workspace": {
        const value = nextValue();
        if (value === undefined || value === "") opts.errors.push("--workspace needs a folder");
        else opts.workspace = value;
        break;
      }
      case "--provider": {
        const value = nextValue();
        if (value === undefined || value.trim() === "") opts.errors.push("--provider needs a name");
        else opts.provider = value.trim();
        break;
      }
      case "--model": {
        const value = nextValue();
        if (value === undefined || value === "") opts.errors.push("--model needs a name");
        else opts.model = value;
        break;
      }
      // NF-073: run budgets; 0 = unlimited, the one convention everywhere.
      case "--max-steps":
      case "--max-tokens":
      case "--max-wall-ms": {
        const value = nextValue();
        const n = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
        if (!Number.isFinite(n) || n < 0) {
          opts.errors.push(`${name} needs a number (0 = unlimited)`);
          break;
        }
        const amount = Math.floor(n);
        opts.budget = opts.budget ?? {};
        if (name === "--max-steps") opts.budget.maxSteps = amount;
        else if (name === "--max-tokens") opts.budget.maxTokens = amount;
        else opts.budget.maxWallMs = amount;
        break;
      }
      default:
        if (name.startsWith("-") && name !== "-") opts.errors.push(`unknown option ${name}`);
        else rest.push(arg);
        break;
    }
  }

  if (rest.length > 0) opts.initialMessage = rest.join(" ");
  return opts;
}

type CoreModule = {
  createRuntime?: (opts: RuntimeOptions) => Promise<Runtime>;
  default?: { createRuntime?: (opts: RuntimeOptions) => Promise<Runtime> };
};

/**
 * `hzcode serve` — the single-attach server (docs/14 §3.2, reduced v1). It
 * speaks NDJSON JSON-RPC over stdio: every stdin line is one request, every
 * response is one stdout line, and `session.event` notifications stream a
 * turn's RuntimeEvents. stdout carries ONLY protocol lines (S15: diagnostics go
 * to stderr). SIGTERM stops gracefully — every live runtime is closed through
 * runtime.close() — and exits 143 like the chat stop path. This is parsed
 * before the chat-first arg handling, so no existing flag behaviour changes.
 */
async function runServe(opts: CliOptions, workspace: string): Promise<number> {
  const server = (await import("./core/server")).createServer({
    workspace,
    // Live worker-backed reader: Bun batches pipe stdin until EOF (stdin-live.ts).
    input: liveStdin(),
    // One protocol line per frame to stdout; nothing else is ever written here.
    output: (line: string) => process.stdout.write(line),
    mock: opts.mock,
    model: opts.model,
  });

  const signals = installSignalAndExitHandlers({
    onShutdown: async () => {
      const done = trackTeardown("serve.stop");
      try {
        await server.stop().catch(() => undefined);
      } finally {
        done();
      }
    },
  });
  // Parent death in stdio server mode triggers clean shutdown; resume=false
  // because liveStdin() reads fd 0 inside its worker thread.
  const stopStdinWatch = watchStdinClose(
    () => {
      void server.stop().catch(() => undefined);
    },
    process.stdin,
    { resume: false },
  );

  process.stderr.write(`hzcode serve: NDJSON JSON-RPC on stdio (workspace ${workspace})\n`);
  try {
    await server.start();
  } catch (err) {
    process.stderr.write(`hzcode serve: ${errorMessage(err)}\n`);
    await server.stop().catch(() => undefined);
    return 1;
  } finally {
    stopStdinWatch();
    signals.dispose();
  }
  await server.stop().catch(() => undefined);
  return signals.resolveExitCode(0);
}

/** Validate that an ACP session `cwd` stays inside the configured `--workspace`. */
export function isAcpCwdContained(
  workspaceRoot: string,
  candidateCwd: string,
): { ok: true; resolved: string } | { ok: false; reason: string } {
  const rootResolved = path.resolve(workspaceRoot);
  const rootReal = fs.existsSync(rootResolved) ? fs.realpathSync(rootResolved) : rootResolved;
  const candResolved = path.resolve(candidateCwd);
  let candReal = candResolved;
  if (fs.existsSync(candResolved)) {
    candReal = fs.realpathSync(candResolved);
  } else {
    let cur = path.dirname(candResolved);
    const tail: string[] = [path.basename(candResolved)];
    while (cur !== path.dirname(cur) && !fs.existsSync(cur)) {
      tail.unshift(path.basename(cur));
      cur = path.dirname(cur);
    }
    if (fs.existsSync(cur)) {
      candReal = path.join(fs.realpathSync(cur), ...tail);
    }
  }
  const rel = path.relative(rootReal, candReal);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    return { ok: true, resolved: candReal };
  }
  return { ok: false, reason: `ACP cwd escapes workspace (${rootResolved})` };
}

/**
 * `hzcode acp` — Agent Client Protocol v2 agent on stdio (ruling 642).
 * IDE hosts attach without a custom fork. Prompts reuse a persistent runtime per session.
 */
const MAX_ACP_SESSIONS = 64;
const MAX_ACP_LINE_BYTES = 16 * 1024 * 1024;

async function runAcp(opts: CliOptions, workspace: string): Promise<number> {
  if (opts.provider !== undefined && opts.provider.trim() !== "") {
    process.env.HZ_PROVIDER = opts.provider.trim();
  }
  const runtimes = new Map<string, Runtime>();
  const closeAllRuntimes = async (): Promise<void> => {
    const entries = [...runtimes.values()];
    runtimes.clear();
    await Promise.all(entries.map((rt) => rt.close().catch(() => undefined)));
  };

  const agent = new (await import("./core/acp-agent")).AcpAgent({
    onNotification: (notification) => {
      process.stdout.write(`${JSON.stringify(notification)}\n`);
    },
    promptHandler: async ({ sessionId, prompt, cwd, signal, onAgentMessageChunk }) => {
      if (signal?.aborted) {
        return { stopReason: "cancelled", text: "" };
      }
      const targetCwd = cwd && cwd.trim() !== "" ? cwd : workspace;
      const check = isAcpCwdContained(workspace, targetCwd);
      if (check.ok === false) {
        throw new Error("reason" in check ? check.reason : "ACP cwd escapes workspace");
      }
      let runtime = runtimes.get(sessionId);
      if (runtime === undefined) {
        if (runtimes.size >= MAX_ACP_SESSIONS) {
          const oldestKey = runtimes.keys().next().value;
          if (oldestKey !== undefined) {
            const oldestRt = runtimes.get(oldestKey);
            runtimes.delete(oldestKey);
            void oldestRt?.close().catch(() => undefined);
          }
        }
        runtime = await createRuntime({
          workspace: check.resolved,
          mock: opts.mock === true,
          model: opts.model,
          allowUntrusted: opts.allowUntrusted === true,
        });
        runtimes.set(sessionId, runtime);
      }
      if (signal?.aborted) {
        runtime.abort();
        return { stopReason: "cancelled", text: "" };
      }
      const onAbort = (): void => {
        runtime.abort();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const notices: string[] = [];
      let out: Awaited<ReturnType<Runtime["send"]>>;
      try {
        out = await runtime.send(prompt, {
          onEvent(ev) {
            if (ev.type === "notice") notices.push(ev.message);
            if (ev.type === "assistant.delta") {
              onAgentMessageChunk?.(ev.text);
            }
          },
        });
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      const text = out.text.trim() !== "" ? out.text : notices.join("\n") || "(empty ACP turn)";
      return { stopReason: out.aborted || signal?.aborted ? "cancelled" : "end_turn", text };
    },
  });

  process.stderr.write(`hzcode acp: ACP v2 agent on stdio (workspace ${workspace})\n`);
  const input = liveStdin();
  const iterator = input[Symbol.asyncIterator]();
  const stopInput = (): void => {
    void iterator.return?.().catch(() => undefined);
  };
  const signals = installSignalAndExitHandlers({
    onShutdown: async () => {
      const done = trackTeardown("acp.close-runtimes");
      try {
        stopInput();
        await closeAllRuntimes();
      } finally {
        done();
      }
    },
  });
  const stopStdinWatch = watchStdinClose(stopInput, process.stdin, { resume: false });
  const MAX_ACP_INFLIGHT_PROMPTS = 16;
  const inFlightPrompts = new Set<Promise<void>>();
  const writeAcpOversizeError = (): void => {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: `ACP line exceeds maximum size (${MAX_ACP_LINE_BYTES} bytes)` },
      })}\n`,
    );
  };
  const processAcpLine = async (line: string): Promise<void> => {
    if (Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) {
      writeAcpOversizeError();
      return;
    }
    let raw: unknown | null;
    try {
      raw = (await import("./core/acp-agent")).parseAcpLine(line);
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `parse error: ${errorMessage(err)}` },
        })}\n`,
      );
      return;
    }
    if (raw === null) return;
    const isPrompt =
      typeof raw === "object" &&
      raw !== null &&
      (raw as { method?: unknown }).method === "session/prompt";
    if (isPrompt) {
      if (inFlightPrompts.size >= MAX_ACP_INFLIGHT_PROMPTS) {
        const reqId = (raw as { id?: unknown }).id;
        const id = typeof reqId === "string" || typeof reqId === "number" ? reqId : null;
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: `too many concurrent session/prompt requests (max ${MAX_ACP_INFLIGHT_PROMPTS})`,
            },
          })}\n`,
        );
        return;
      }
      // Dispatch session/prompt concurrently so stdin stays readable for session/cancel.
      const task = agent
        .handleMessage(raw)
        .then((response) => {
          if (response !== null) process.stdout.write(`${JSON.stringify(response)}\n`);
        })
        .catch((err) => {
          const reqId = (raw as { id?: unknown }).id;
          const id = typeof reqId === "string" || typeof reqId === "number" ? reqId : null;
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32603, message: errorMessage(err) },
            })}\n`,
          );
        })
        .finally(() => {
          inFlightPrompts.delete(task);
        });
      inFlightPrompts.add(task);
      return;
    }
    let response: unknown;
    try {
      response = await agent.handleMessage(raw);
    } catch (err) {
      const reqId = (raw as { id?: unknown }).id;
      const id = typeof reqId === "string" || typeof reqId === "number" ? reqId : null;
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: errorMessage(err) } })}\n`,
      );
      return;
    }
    if (response !== null) process.stdout.write(`${JSON.stringify(response)}\n`);
  };
  let buffer = "";
  let bufferBytes = 0;
  let droppingOversizeLine = false;
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      const chunk = next.value;
      const textChunk = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      let scan = textChunk;
      if (droppingOversizeLine) {
        const nlPos = scan.indexOf("\n");
        if (nlPos === -1) continue;
        droppingOversizeLine = false;
        scan = scan.slice(nlPos + 1);
      }
      const firstNl = scan.indexOf("\n");
      if (firstNl === -1) {
        const chunkBytes = Buffer.byteLength(scan, "utf8");
        if (bufferBytes + chunkBytes > MAX_ACP_LINE_BYTES) {
          buffer = "";
          bufferBytes = 0;
          droppingOversizeLine = true;
          writeAcpOversizeError();
        } else {
          buffer += scan;
          bufferBytes += chunkBytes;
        }
        continue;
      }
      const parts = scan.split("\n");
      const firstHead = parts[0] ?? "";
      const firstBytes = bufferBytes + Buffer.byteLength(firstHead, "utf8");
      const firstLine = buffer + firstHead;
      buffer = "";
      bufferBytes = 0;
      if (firstBytes > MAX_ACP_LINE_BYTES) {
        writeAcpOversizeError();
      } else {
        await processAcpLine(firstLine);
      }
      for (let i = 1; i < parts.length - 1; i++) {
        const midLine = parts[i] ?? "";
        if (Buffer.byteLength(midLine, "utf8") > MAX_ACP_LINE_BYTES) {
          writeAcpOversizeError();
        } else {
          await processAcpLine(midLine);
        }
      }
      const tail = parts[parts.length - 1] ?? "";
      const tailBytes = Buffer.byteLength(tail, "utf8");
      if (tailBytes > MAX_ACP_LINE_BYTES) {
        buffer = "";
        bufferBytes = 0;
        droppingOversizeLine = true;
        writeAcpOversizeError();
      } else {
        buffer = tail;
        bufferBytes = tailBytes;
      }
    }
    if (!droppingOversizeLine && buffer.trim() !== "") {
      await processAcpLine(buffer);
    }
    if (inFlightPrompts.size > 0) {
      await Promise.allSettled(inFlightPrompts);
    }
  } finally {
    stopStdinWatch();
    signals.dispose();
    await closeAllRuntimes();
  }
  return signals.resolveExitCode(0);
}

/** `hzcode h2h` — reproducible head-to-head bench scaffold (ruling 644). */
export async function runH2hCommand(args: string[]): Promise<number> {
  const { defaultH2HTasks, h2hLiveEnabled, h2hPublication, runHeadToHeadBench, writeH2HReport, writeH2HReportGuarded } = await import("./core/head-to-head-bench");
  let live = h2hLiveEnabled(process.env);
  let tasks = 25;
  let workspace = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? "");
    if (a === "--live") {
      live = true;
    } else if (a === "--tasks" || a.startsWith("--tasks=")) {
      const raw = a.includes("=") ? a.slice("--tasks=".length) : args[i + 1];
      if (raw === undefined || raw.trim() === "" || (!a.includes("=") && raw.startsWith("-"))) {
        process.stderr.write("hzcode h2h: --tasks needs a positive integer\n");
        return 2;
      }
      if (!a.includes("=")) i += 1;
      tasks = Number(raw);
      if (!Number.isInteger(tasks) || tasks < 1) {
        process.stderr.write("hzcode h2h: --tasks needs a positive integer\n");
        return 2;
      }
    } else if (a === "--workspace" || a.startsWith("--workspace=")) {
      const raw = a.includes("=") ? a.slice("--workspace=".length) : args[i + 1];
      if (raw === undefined || raw === "" || (!a.includes("=") && raw.startsWith("-"))) {
        process.stderr.write("hzcode h2h: --workspace needs a folder\n");
        return 2;
      }
      if (!a.includes("=")) i += 1;
      workspace = path.resolve(raw);
    } else if (a === "--help" || a === "-h") {
      process.stdout.write("usage: hzcode h2h [--live] [--tasks N] [--workspace <path>]\n");
      return 0;
    } else {
      process.stderr.write(
        `hzcode h2h: unknown argument ${a}\nusage: hzcode h2h [--live] [--tasks N] [--workspace <path>]\n`,
      );
      return 2;
    }
  }
  const report = runHeadToHeadBench({ tasks: defaultH2HTasks(tasks), live });
  // Ruling 1372: under EffectHost-on the report lands via the OwnerLog kernel route.
  let h2hKernel: KernelClient | undefined;
  if (effectHostKernelMode(process.env) !== "off") {
    h2hKernel = new KernelClient({ workspace });
  }
  try {
    if (h2hKernel !== undefined) await h2hKernel.start();
    const out =
      h2hKernel !== undefined && h2hKernel.mode === "trusted"
        ? await writeH2HReportGuarded(h2hKernel, workspace, report)
        : await writeH2HReport(workspace, report);
    process.stdout.write(`${report.summary}\n`);
    // H-7: publish the h2h counts under the metric contract; the human
    // summary above stays byte-identical (rulings 505→620 precedent).
    for (const block of h2hPublication(report)) process.stdout.write(`${block}\n`);
    process.stdout.write(`wrote ${out}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`hzcode h2h: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    await h2hKernel?.close().catch(() => undefined);
  }
}

/** `hzcode verify-artifact` — build a Verification Artifact (ruling 643). */
export async function runVerifyArtifactCommand(args: string[]): Promise<number> {
  const { buildVerificationArtifact, screenshotEntry, writeVerificationArtifact, writeVerificationArtifactGuarded } = await import("./core/verification-artifact");
  let goal = "";
  let plan = "";
  let diff = "";
  let testOut = "";
  let browserUrl: string | undefined;
  let workspace = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? "");
    const takeVal = (flag: string): string | undefined => {
      if (a.includes("=")) return a.slice(flag.length + 1);
      const next = args[i + 1];
      if (next === undefined || String(next).startsWith("-")) return undefined;
      i += 1;
      return next;
    };
    if (a === "--goal" || a.startsWith("--goal=")) {
      const v = takeVal("--goal");
      if (v === undefined) { process.stderr.write("hzcode verify-artifact: --goal needs a value\n"); return 2; }
      goal = v;
    } else if (a === "--plan" || a.startsWith("--plan=")) {
      const v = takeVal("--plan");
      if (v === undefined) { process.stderr.write("hzcode verify-artifact: --plan needs a value\n"); return 2; }
      plan = v;
    } else if (a === "--diff" || a.startsWith("--diff=")) {
      const v = takeVal("--diff");
      if (v === undefined) { process.stderr.write("hzcode verify-artifact: --diff needs a value\n"); return 2; }
      diff = v;
    } else if (a === "--test" || a.startsWith("--test=")) {
      const v = takeVal("--test");
      if (v === undefined) { process.stderr.write("hzcode verify-artifact: --test needs a value\n"); return 2; }
      testOut = v;
    } else if (a === "--browser-url" || a.startsWith("--browser-url=")) {
      const v = takeVal("--browser-url");
      if (v === undefined) { process.stderr.write("hzcode verify-artifact: --browser-url needs a value\n"); return 2; }
      browserUrl = v;
    } else if (a === "--workspace" || a.startsWith("--workspace=")) {
      const v = takeVal("--workspace");
      if (v === undefined || v === "") { process.stderr.write("hzcode verify-artifact: --workspace needs a folder\n"); return 2; }
      workspace = path.resolve(v);
    } else if (a === "--help" || a === "-h") {
      process.stdout.write(
        "usage: hzcode verify-artifact --goal <text> [--plan ...] [--diff ...] [--test ...] [--browser-url <url>] [--workspace <path>]\n",
      );
      return 0;
    } else {
      process.stderr.write(`hzcode verify-artifact: unknown argument ${a}\n`);
      return 2;
    }
  }
  if (goal.trim() === "") {
    process.stderr.write("hzcode verify-artifact: --goal is required\n");
    return 2;
  }
  // Rulings 1374/1384: under EffectHost-on screenshot + artifact land via OwnerLog.
  let verifyKernel: KernelClient | undefined;
  if (effectHostKernelMode(process.env) !== "off") {
    verifyKernel = new KernelClient({ workspace });
    await verifyKernel.start();
  }
  const screenshots = [];
  if (browserUrl !== undefined) {
    const shot = await (await import("./core/browser-cdp")).captureBrowserScreenshot({ workspace, navigateUrl: browserUrl, kernel: verifyKernel });
    if (shot.ok === false) {
      process.stderr.write(`hzcode verify-artifact: browser capture failed: ${shot.error}\n`);
      await verifyKernel?.close().catch(() => undefined);
      return 1;
    }
    screenshots.push(screenshotEntry(shot.path, fs.readFileSync(shot.path), `url=${shot.url}`));
  }
  const artifact = buildVerificationArtifact({
    goal,
    plan: plan || undefined,
    diffSummary: diff || undefined,
    testOutput: testOut || undefined,
    browserScreenshots: screenshots,
  });
  try {
    const out =
      verifyKernel !== undefined && verifyKernel.mode === "trusted"
        ? await writeVerificationArtifactGuarded(verifyKernel, workspace, artifact)
        : await writeVerificationArtifact(workspace, artifact);
    process.stdout.write(`verification artifact ${artifact.artifactDigest.slice(0, 16)}… → ${out}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(
      `hzcode verify-artifact: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  } finally {
    await verifyKernel?.close().catch(() => undefined);
  }
}

/** `hzcode tasks [--json] [--workspace <path>]`: inspect task board and WIP gate status. */
export function runTasksCommand(args: string[]): number {
  let json = false;
  let workspace = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? "");
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: hzcode tasks [--json] [--workspace <path>]\n");
      return 0;
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice("--workspace=".length) : args[i + 1];
      if (value === undefined || value === "" || (!arg.includes("=") && String(value).startsWith("-"))) {
        process.stderr.write("hzcode tasks: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = path.resolve(value);
    } else {
      process.stderr.write(
        `hzcode tasks: unknown argument ${arg}\nusage: hzcode tasks [--json] [--workspace <path>]\n`,
      );
      return 2;
    }
  }
  const board = loadTaskBoard(workspace);
  if (json) {
    process.stdout.write(`${JSON.stringify(board, null, 2)}\n`);
    return board.ok ? 0 : 1;
  }
  if (!board.ok) {
    process.stderr.write("hzcode tasks: WIP violations found:\n");
    for (const v of board.violations) process.stderr.write(`  - ${v}\n`);
    return 1;
  }
  if (board.items.length === 0) {
    process.stdout.write("hzcode tasks: no tasks defined (create .hz/wip.json). Active: 0, WIP=1\n");
    return 0;
  }
  process.stdout.write(`Task Board (WIP=1, Active: ${board.activeCount}):\n`);
  for (const item of board.items) {
    const mark =
      item.status === "passed"
        ? "[x]"
        : item.status === "in_progress" || item.status === "active"
          ? "[*]"
          : "[ ]";
    process.stdout.write(`  ${mark} ${item.id}: ${item.name ?? "unnamed"} (${item.status ?? "pending"})\n`);
  }
  return 0;
}

/** `hzcode doctor [--json] [--workspace <path>]`: diagnose only, exit 1 on any FAIL. */
async function runDoctorCommand(args: string[]): Promise<number> {
  let json = false;
  let fixCheck: string | undefined;
  let allowUntrusted = false;
  let workspace = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? "");
    if (arg === "--json") json = true;
    else if (arg === "--allow-untrusted") allowUntrusted = true;
    else if (arg === "--fix" || arg.startsWith("--fix=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[i + 1];
      if (value === undefined || value === "" || (!arg.includes("=") && String(value).startsWith("--"))) {
        process.stderr.write("hzcode: --fix needs a check id (e.g. effect.host)\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      fixCheck = value;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "hzcode doctor [--json] [--fix <check>] [--workspace <path>] [--allow-untrusted]\n  check bun, the kernel (path + sha256 + pin), config, provider, workspace, git and terminal; prints OK/WARN/FAIL with a fix per problem; --fix prints read-only export hints for one check id; --allow-untrusted reports the chosen write-enabled fallback mode; exits 1 on FAIL; changes nothing\n",
      );
      return 0;
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[i + 1];
      if (value === undefined || value === "" || (!arg.includes("=") && String(value).startsWith("--"))) {
        process.stderr.write("hzcode: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = value;
    } else {
      process.stderr.write(`hzcode: doctor: unknown argument ${arg}\ntry 'hzcode doctor --help'\n`);
      return 2;
    }
  }
  const {
    doctorExitCode,
    doctorFixSuggestion,
    doctorPublication,
    realDoctorEnv,
    renderDoctor,
    renderDoctorJson,
    runDoctor,
  } = await import("./core/doctor");
  const env = realDoctorEnv(path.resolve(workspace), process.env, { allowUntrusted });
  const checks = runDoctor(env);
  const liveCache = env.env.HZ_LIVE_CACHE;
  const liveCacheOn =
    typeof liveCache === "string" && ["1", "true", "on"].includes(liveCache.trim().toLowerCase());
  if (liveCacheOn && fixCheck === undefined) {
    process.stderr.write(
      "hzcode doctor: HZ_LIVE_CACHE=1 — live cache-hit probe is opt-in; doctor reports hermetic status only (see provider.cache.hit)\n",
    );
  }
  const responsesSteer = env.env.HZ_RESPONSES_STEER;
  const responsesSteerOn =
    typeof responsesSteer === "string" &&
    ["1", "true", "yes", "on"].includes(responsesSteer.trim().toLowerCase());
  if (responsesSteerOn && fixCheck === undefined) {
    process.stderr.write(
      "hzcode doctor: HZ_RESPONSES_STEER=1 — Responses steer is opt-in; doctor reports hermetic wire status only (see provider.responses.steer)\n",
    );
  }
  if (fixCheck !== undefined) {
    const lines = doctorFixSuggestion(fixCheck, env.env as Record<string, string | undefined>);
    if (lines === undefined) {
      process.stderr.write(`hzcode doctor --fix: no suggestions for check id ${fixCheck}\n`);
      return 2;
    }
    process.stdout.write(`doctor --fix ${fixCheck} (read-only suggestions; nothing changed)\n`);
    for (const line of lines) process.stdout.write(`${line}\n`);
    return 0;
  }
  const ws = path.resolve(workspace);
  process.stdout.write(
    (json
      ? renderDoctorJson(checks, ws, env.home)
      : renderDoctor(checks)) + "\n",
  );
  if (!json) {
    for (const block of doctorPublication(checks, ws, env.home)) {
      process.stdout.write(`${block}\n`);
    }
  }
  return doctorExitCode(checks);
}

function runEffectCommand(args: string[]): number {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(
      "usage: hzcode effect reconcile [--workspace <path>] [--session <id>] [--probe]\n  observe-only reconcile simulation; --probe adds read-only fs/vcs probes (docs/06); no ledger writes\n",
    );
    return args.length === 0 ? 2 : 0;
  }
  if (args[0] !== "reconcile") {
    process.stderr.write(
      "usage: hzcode effect reconcile [--workspace <path>] [--session <id>] [--probe]\n",
    );
    return 2;
  }
  let workspace = process.cwd();
  let sessionId: string | undefined;
  let probe = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--probe") probe = true;
    else if (arg === "--session") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        process.stderr.write("hzcode effect reconcile: --session needs an id\n");
        return 2;
      }
      sessionId = value;
      i += 1;
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[i + 1];
      if (value === undefined || value === "") {
        process.stderr.write("hzcode: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = value;
    } else {
      process.stderr.write(`hzcode effect reconcile: unknown argument ${arg}\n`);
      return 2;
    }
  }
  workspace = path.resolve(workspace);
  try {
    const opts = { sessionId, probe };
    process.stdout.write(`${renderEffectReconcile(workspace, opts)}\n`);
    // H-7 (ruling 613): emit contracted blocks on the CLI (human table stays first).
    for (const block of effectReconcilePublication(workspace, opts)) {
      process.stdout.write(`${block}\n`);
    }
    return effectReconcileExitCode(workspace, opts);
  } catch (err) {
    process.stderr.write(`hzcode effect reconcile: ${errorMessage(err)}\n`);
    return 1;
  }
}

async function runReceiptCommand(args: string[]): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write("usage: hzcode receipt show <receiptId> [--workspace <path>]\n");
    return args.length === 0 ? 2 : 0;
  }
  let workspace = process.cwd();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[i + 1];
      if (value === undefined || value === "") {
        process.stderr.write("hzcode: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = value;
    } else {
      rest.push(arg);
    }
  }
  workspace = path.resolve(workspace);
  if (rest[0] !== "show") {
    process.stderr.write("usage: hzcode receipt show <receiptId> [--workspace <path>]\n");
    return 2;
  }
  const receiptId = rest[1];
  if (receiptId === undefined || receiptId.startsWith("--")) {
    process.stderr.write("hzcode receipt show: missing receipt id\n");
    return 2;
  }
  try {
    const { inspectReceiptShow, receiptShowPublication } = await import("./core/receipt-cli");
    const shown = inspectReceiptShow(workspace, receiptId);
    process.stdout.write(`${shown.text}\n`);
    for (const block of receiptShowPublication({ found: true, chainOk: shown.chainOk })) {
      process.stdout.write(`${block}\n`);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`hzcode receipt show: ${errorMessage(err)}\n`);
    return 1;
  }
}

async function runSessionCommand(args: string[]): Promise<number> {
  if (args.length === 0) {
    process.stderr.write(
      "usage: hzcode session list [--workspace <path>] | hzcode session fork <id> [--at n] | hzcode session export <id> [-o path] | hzcode session verify <id> [--workspace <path>] | hzcode session resolve <admissionId> requeue|drop|cancel [--workspace <path>]\n",
    );
    return 2;
  }
  let workspace = process.cwd();
  const verb = args[0];
  const rest: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[i + 1];
      if (value === undefined || value === "") {
        process.stderr.write("hzcode: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = value;
    } else {
      rest.push(arg);
    }
  }
  workspace = path.resolve(workspace);
  try {
    if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
      process.stderr.write(`hzcode: not a folder: ${workspace}\n`);
      return 2;
    }
  } catch (err) {
    process.stderr.write(`hzcode: cannot use ${workspace}: ${errorMessage(err)}\n`);
    return 2;
  }
  if (verb === "list") {
    const { formatSessionList, listSessionsPage, sessionListPublication } = await import("./core/session-cli");
    const page = listSessionsPage(workspace);
    process.stdout.write(`${formatSessionList(page.rows)}\n`);
    for (const block of sessionListPublication({ listed: page.rows.length, limit: page.limit })) {
      process.stdout.write(`${block}\n`);
    }
    return 0;
  }
  if (verb === "export") {
    const sessionId = rest[0];
    if (sessionId === undefined || sessionId.startsWith("--")) {
      process.stderr.write("usage: hzcode session export <sessionId> [-o <path>]\n");
      return 2;
    }
    let out: string | undefined;
    for (let j = 1; j < rest.length; j += 1) {
      if (rest[j] === "-o" || rest[j] === "--output") {
        const p = rest[j + 1];
        if (p === undefined || p.startsWith("-")) {
          process.stderr.write("hzcode session export: -o needs a file path\n");
          return 2;
        }
        out = p;
        j += 1;
      } else {
        process.stderr.write(`hzcode session export: unknown argument ${rest[j]}\n`);
        return 2;
      }
    }
    try {
      const { exportSessionCli, sessionExportPublication } = await import("./core/session-cli");
      const result = await exportSessionCli(workspace, sessionId, { out });
      process.stdout.write(
        `exported ${result.messageCount} message(s), ${result.checkpointCount} checkpoint(s)` +
          (result.eventCount > 0 ? `, ${result.eventCount} event(s)` : "") +
          ` → ${result.path}\n`,
      );
      for (const block of sessionExportPublication(result)) process.stdout.write(`${block}\n`);
      return 0;
    } catch (err) {
      process.stderr.write(`hzcode session export: ${errorMessage(err)}\n`);
      return 1;
    }
  }
  if (verb === "verify") {
    const sessionId = rest[0];
    if (sessionId === undefined || sessionId.startsWith("--")) {
      process.stderr.write("usage: hzcode session verify <sessionId> [--workspace <path>]\n");
      return 2;
    }
    for (let j = 1; j < rest.length; j += 1) {
      process.stderr.write(`hzcode session verify: unknown argument ${rest[j]}\n`);
      return 2;
    }
    try {
      const {
        buildSessionVerifyReportAsync,
        renderSessionVerify,
        sessionVerifyAutoEmitLine,
        sessionVerifyExitCode,
        sessionVerifyPublication,
      } = await import("./core/session-verify-cli");
      const report = await buildSessionVerifyReportAsync(workspace, sessionId);
      const autoEmitLine = await sessionVerifyAutoEmitLine(report);
      process.stdout.write(
        `${renderSessionVerify(report)}${autoEmitLine !== undefined ? `\n${autoEmitLine}` : ""}\n`,
      );
      for (const block of sessionVerifyPublication(report)) process.stdout.write(`${block}\n`);
      return sessionVerifyExitCode(report);
    } catch (err) {
      process.stderr.write(`hzcode session verify: ${errorMessage(err)}\n`);
      return 1;
    }
  }
  if (verb === "resolve") {
    const admissionId = rest[0];
    const decision = rest[1];
    if (admissionId === undefined || admissionId.startsWith("--") || decision === undefined) {
      process.stderr.write("usage: hzcode session resolve <admissionId> requeue|drop|cancel [--workspace <path>]\n");
      return 2;
    }
    if (decision !== "requeue" && decision !== "drop" && decision !== "cancel") {
      process.stderr.write(`hzcode session resolve: unknown decision ${decision} (use requeue, drop, or cancel)\n`);
      return 2;
    }
    try {
      const { SessionStore } = await import("./core/session");
      const { AdmissionQueue } = await import("./core/admission");
      const store = new SessionStore(workspace);
      try {
        const row = new AdmissionQueue(store).resolve(admissionId, decision);
        if (row === undefined) {
          process.stderr.write(
            `hzcode session resolve: admission ${admissionId} not found or not resolvable with ${decision}\n`,
          );
          return 1;
        }
        process.stdout.write(
          `resolved admission ${row.id} (${row.sessionId}) → ${row.state}${row.evidence ? ` (evidence: ${row.evidence})` : ""}\n`,
        );
        return 0;
      } finally {
        store.close();
      }
    } catch (err) {
      process.stderr.write(`hzcode session resolve: ${errorMessage(err)}\n`);
      return 1;
    }
  }
  if (verb === "fork") {
    const parentId = rest[0];
    if (parentId === undefined || parentId.startsWith("--")) {
      process.stderr.write("usage: hzcode session fork <parentSessionId> [--at n]\n");
      return 2;
    }
    let at: number | undefined;
    for (let j = 1; j < rest.length; j += 1) {
      if (rest[j] === "--at") {
        const n = Number(rest[j + 1]);
        if (!Number.isInteger(n) || n < 0) {
          process.stderr.write("hzcode: --at must be a non-negative integer\n");
          return 2;
        }
        at = n;
        j += 1;
      } else {
        process.stderr.write(`hzcode session fork: unknown argument ${rest[j]}\n`);
        return 2;
      }
    }
    try {
      const { forkSessionCli } = await import("./core/session-cli");
      const child = forkSessionCli(workspace, parentId, { at });
      process.stdout.write(`forked ${parentId} → ${child.childId} (${child.title}) at message ${child.messageIndex}\n`);
      return 0;
    } catch (err) {
      process.stderr.write(`hzcode session fork: ${errorMessage(err)}\n`);
      return 1;
    }
  }
  process.stderr.write(`hzcode session: unknown verb ${verb}\n`);
  return 2;
}

async function runConfigCommand(args: string[]): Promise<number> {
  if (args[0] !== "check" || args.length > 2) {
    process.stderr.write("usage: hzcode config check [file]\n");
    return 2;
  }
  const check = args[1] !== undefined ? checkConfigFile(path.resolve(args[1])) : checkConfigFile();
  process.stdout.write(renderConfigCheck(check) + "\n");
  for (const block of configCheckPublication(check)) process.stdout.write(block + "\n");
  // I-4 / ruling 506 residual: `config.invalid` local analytics from the config
  // call site. Only the observed error-code token crosses into the log — never
  // the rejected key/value text, the file path, or any secret.
  const invalid = check.unknown.length > 0 || check.rejected.length > 0;
  if (invalid) {
    await appendAnalyticsEvent({
      workspace: process.cwd(),
      event: "config.invalid",
      errorCode: check.rejected.length > 0 ? "rejected" : "unknown-key",
    });
  }
  return invalid ? 1 : 0;
}

/** Build Bun argv for `--worktree` re-exec, preserving the `--no-env-file` trust boundary. */
export function buildReexecArgs(script: string, dest: string, argvTail: string[]): string[] {
  const filtered: string[] = [];
  for (let i = 0; i < argvTail.length; i += 1) {
    const arg = argvTail[i] ?? "";
    if (arg === "--worktree" || arg === "--workspace") {
      const next = argvTail[i + 1];
      if (next !== undefined && !String(next).startsWith("--")) i += 1;
      continue;
    }
    if (arg.startsWith("--worktree=") || arg.startsWith("--workspace=")) continue;
    filtered.push(arg);
  }
  return ["--no-env-file", "run", script, "--workspace", dest, ...filtered];
}

/** Re-run this entry with `--workspace` after creating a worktree. */
function reexecInWorkspace(dest: string, argvTail: string[]): number {
  const script = process.argv[1] ?? "";
  const args = buildReexecArgs(script, dest, argvTail);
  const res = spawnSync(process.execPath, args, { stdio: "inherit", cwd: dest });
  const code = res.status;
  return typeof code === "number" ? code : 1;
}

const SAFE_GIT_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
];

function gitWorktreePorcelain(cwd: string): string | undefined {
  const r = spawnSync("git", [...SAFE_GIT_CONFIG, "worktree", "list", "--porcelain"], {
    cwd,
    encoding: "utf8",
    env: { ...scrubEnv(), GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.status !== 0) return undefined;
  return r.stdout ?? "";
}

async function runWorktreeBootstrap(opts: CliOptions, workspace: string): Promise<number> {
  const name = opts.worktree ?? "";
  const porcelain = gitWorktreePorcelain(workspace);
  const decision = resolveWorktreeAcquire(workspace, name, {
    max: worktreePoolMaxFromEnv(process.env),
    porcelain: porcelain ?? "",
  });
  if (decision.kind === "refuse") {
    process.stderr.write(`hzcode: ${decision.reason}\n`);
    return decision.reason.startsWith("invalid worktree") || decision.reason.includes("required") ? 2 : 1;
  }
  const dest = decision.dest;
  if (decision.kind === "reuse") {
    process.stderr.write(`hzcode: worktree: reusing idle pool tree ${dest} (branch ${decision.branch})\n`);
    return reexecInWorkspace(dest, process.argv.slice(2));
  }
  const mod = core as unknown as CoreModule;
  const createRuntime = typeof mod.createRuntime === "function" ? mod.createRuntime : mod?.default?.createRuntime;
  if (typeof createRuntime !== "function") {
    process.stderr.write("hzcode: the runtime is missing from this build (app/src/core)\n");
    return 1;
  }
  let runtime: Runtime;
  try {
    runtime = await createRuntime({ workspace, mock: opts.mock, permissionMode: "default", allowUntrusted: opts.allowUntrusted });
  } catch (err) {
    process.stderr.write(`hzcode: worktree: ${errorMessage(err)}\n`);
    return 1;
  }
  const extras = runtime as Runtime & {
    runGuardedShell?: (
      command: string,
      opts?: { sandboxMode?: "read-only" | "workspace-write" | "danger-full-access" },
    ) => Promise<{ ok: boolean; output: string }>;
  };
  try {
    const ui = createApprovalUi(Boolean(process.stdin.isTTY));
    ui.runtime = runtime;
    installApprovalHandler(ui);
    installAskUserHandler(ui);
    if (typeof extras.runGuardedShell !== "function") {
      process.stderr.write("hzcode: worktree: this build cannot run a guarded command\n");
      return 1;
    }
    const out = await extras.runGuardedShell(decision.command, { sandboxMode: "danger-full-access" });
    if (!out.ok) {
      process.stderr.write(`hzcode: worktree: ${out.output.trim() || "git worktree add failed"}\n`);
      return 1;
    }
    process.stderr.write(`hzcode: worktree ${dest} (branch ${decision.branch})\n`);
  } finally {
    try {
      await runtime.close();
    } catch {
      /* closing */
    }
  }
  return reexecInWorkspace(dest, process.argv.slice(2));
}

/** `hzcode login|logout <provider>` — OAuth PKCE when the registry entry has `oauth` (docs/33 §5.6). */
export async function runLoginCommand(args: string[]): Promise<number> {
  const verb = args[0];
  const device = args.includes("--device");
  const provider = args.find((a, i) => i > 0 && !a.startsWith("-"))?.trim();
  if (!provider) {
    if (verb !== "logout" && Boolean(process.stdin.isTTY)) {
      const { runAuthWizard } = await import("./tui/onboarding-wizard");
      const res = await runAuthWizard();
      return res.configured ? 0 : 1;
    }
    process.stderr.write(
      verb === "logout" ? "usage: hzcode logout <provider>\n" : `usage: hzcode ${verb} <provider> [--device]\n`,
    );
    return 2;
  }
  const { loadConfig } = await import("./core/config");
  const { providerHasOAuth, runOAuthLogout, runOAuthLogoutViaKernel, runPkceLogin } = await import("./core/auth/login");
  const { providerHasDeviceOAuth, runDeviceCodeLogin } = await import("./core/auth/device");
  const { cliApproveFromStdin } = await import("./core/cli-approve");
  const config = loadConfig();
  const entry = config.providers?.providers.find((p) => p.id === provider.toLowerCase());
  // Ruling **1306**: under EffectHost-on the credential commits land through
  // the OwnerLog home route (sync writers refuse there). Ruling **1313**:
  // guard asks prompt on TTY stdin ([y/N], default deny); non-TTY declines.
  let authKernel: KernelClient | undefined;
  if (effectHostKernelMode(process.env) !== "off") {
    authKernel = new KernelClient({ workspace: process.cwd() });
    await authKernel.start();
  }
  const stopAuthKernel = async (): Promise<void> => {
    if (authKernel !== undefined) {
      await authKernel.close().catch(() => undefined);
      authKernel = undefined;
    }
  };
  if (verb === "logout") {
    try {
      if (authKernel !== undefined) {
        await runOAuthLogoutViaKernel(authKernel, provider.toLowerCase(), undefined, { approve: cliApproveFromStdin });
      } else {
        await runOAuthLogout(provider.toLowerCase());
      }
      await stopAuthKernel();
      return 0;
    } catch (e) {
      await stopAuthKernel();
      process.stderr.write(`hzcode logout: ${errorMessage(e)}\n`);
      return 1;
    }
  }
  if (entry === undefined) {
    const { findWizardProvider, runAuthWizard } = await import("./tui/onboarding-wizard");
    if (findWizardProvider(provider) && Boolean(process.stdin.isTTY)) {
      const res = await runAuthWizard({ providerId: provider });
      return res.configured ? 0 : 1;
    }
    process.stderr.write(`hzcode login: unknown provider id ${JSON.stringify(provider)} in user config providers[] (tip: run /connect inside hzcode or hzcode login in a TTY)\n`);
    return 1;
  }
  if (device) {
    if (!providerHasDeviceOAuth(entry)) {
      process.stderr.write(
        `hzcode login: provider ${entry.id} needs oauth.deviceAuthorizationUrl, tokenUrl and clientId for --device\n`,
      );
      return 1;
    }
    try {
      await runDeviceCodeLogin(entry, { kernel: authKernel, approve: cliApproveFromStdin });
      await stopAuthKernel();
      return 0;
    } catch (e) {
      await stopAuthKernel();
      process.stderr.write(`hzcode login: ${errorMessage(e)}\n`);
      return 1;
    }
  }
  if (!providerHasOAuth(entry)) {
    process.stderr.write(
      `hzcode login: provider ${entry.id} has no oauth block (authorizeUrl, tokenUrl, clientId); use HZ_API_KEY or apiKey until configured\n`,
    );
    return 1;
  }
  try {
    await runPkceLogin(entry, undefined, { kernel: authKernel, approve: cliApproveFromStdin });
    await stopAuthKernel();
    return 0;
  } catch (e) {
    await stopAuthKernel();
    process.stderr.write(`hzcode login: ${errorMessage(e)}\n`);
    return 1;
  }
}

/** `hzcode tui relaunch` — consume one-shot handoff (docs/13 D2 reduced). */
export function runTuiCommand(args: string[]): number {
  if (args[0] === "--help" || args[0] === "-h") {
    process.stdout.write("usage: hzcode tui relaunch [--workspace <path>]  (consumes <state>/tui-handoff.json)\n");
    return 0;
  }
  if (args[0] !== "relaunch") {
    process.stderr.write("usage: hzcode tui relaunch [--workspace <path>]  (consumes <state>/tui-handoff.json)\n");
    return 2;
  }
  let workspace = process.cwd();
  for (let i = 1; i < args.length; i += 1) {
    const arg = String(args[i] ?? "");
    if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: hzcode tui relaunch [--workspace <path>]  (consumes <state>/tui-handoff.json)\n");
      return 0;
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice("--workspace=".length) : args[i + 1];
      if (value === undefined || value === "" || (!arg.includes("=") && String(value).startsWith("-"))) {
        process.stderr.write("hzcode tui relaunch: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = path.resolve(value);
    } else {
      process.stderr.write(
        `hzcode tui relaunch: unknown argument ${arg}\nusage: hzcode tui relaunch [--workspace <path>]\n`,
      );
      return 2;
    }
  }
  const handoff = consumeTuiHandoff(workspace);
  if (handoff === undefined) {
    process.stderr.write("hzcode tui relaunch: no handoff file (nothing to restore)\n");
    return 1;
  }
  process.stdout.write(
    `relaunch handoff consumed: session ${handoff.sessionId}, mode ${handoff.mode}, draft ${handoff.draft.length} bytes\n`,
  );
  // H-7 (ruling 615): emit contracted draft-byte count after the human line.
  for (const block of tuiRelaunchPublication({ draftBytes: handoff.draft.length })) {
    process.stdout.write(`${block}\n`);
  }
  return 0;
}

/** `hzcode keybind check [file]` — validate keybind override JSON (docs/33 §5.19). */
function runKeybindCommand(args: string[]): number {
  if (args[0] !== "check") {
    process.stderr.write("usage: hzcode keybind check [overrides.json]\n");
    return 2;
  }
  const file = args[1];
  let overrides: Record<string, string> = {};
  if (file !== undefined) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        process.stderr.write(`hzcode keybind check: ${file} must be a JSON object of actionId → chord\n`);
        return 1;
      }
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v !== "string") {
          process.stderr.write(`hzcode keybind check: ${file}: ${k} must be a string chord\n`);
          return 1;
        }
        overrides[k] = v;
      }
    } catch (e) {
      process.stderr.write(`hzcode keybind check: ${errorMessage(e)}\n`);
      return 1;
    }
  }
  const km = defaultKeymap();
  const errors = checkKeymapOverrides(overrides, km);
  const n = Object.keys(overrides).length;
  if (errors.length > 0) {
    for (const err of errors) process.stderr.write(`hzcode keybind check: ${err}\n`);
    for (const block of keybindCheckPublication({
      overrideCount: n,
      actionCount: km.actions.length,
      errorCount: errors.length,
    })) {
      process.stdout.write(`${block}\n`);
    }
    return 1;
  }
  process.stdout.write(
    n === 0
      ? `keybind check ok (defaults, ${km.actions.length} actions)\n`
      : `keybind check ok (${n} override(s))\n`,
  );
  // H-7 (ruling 616): emit contracted counts after the human line.
  for (const block of keybindCheckPublication({
    overrideCount: n,
    actionCount: km.actions.length,
    errorCount: 0,
  })) {
    process.stdout.write(`${block}\n`);
  }
  return 0;
}

/** `hzcode models refresh [--force] [--workspace <path>]` — conditional fetch + user cache (docs/33 §5.8). */
export async function runModelsCommand(args: string[]): Promise<number> {
  if (args[0] === "--help" || args[0] === "-h") {
    process.stdout.write("usage: hzcode models refresh [--force] [--workspace <path>]\n");
    return 0;
  }
  if (args[0] !== "refresh") {
    process.stderr.write("usage: hzcode models refresh [--force] [--workspace <path>]\n");
    return 2;
  }
  let force = false;
  let workspace = process.cwd();
  for (let i = 1; i < args.length; i += 1) {
    const arg = String(args[i] ?? "");
    if (arg === "--force" || arg === "-f") {
      force = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: hzcode models refresh [--force] [--workspace <path>]\n");
      return 0;
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice("--workspace=".length) : args[i + 1];
      if (value === undefined || value === "" || (!arg.includes("=") && String(value).startsWith("-"))) {
        process.stderr.write("hzcode models refresh: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = path.resolve(value);
    } else {
      process.stderr.write(
        `hzcode models refresh: unknown argument ${arg}\nusage: hzcode models refresh [--force] [--workspace <path>]\n`,
      );
      return 2;
    }
  }
  const kernel = new KernelClient({ workspace });
  try {
    await kernel.start();
    const sourceBase = (process.env.HZ_MODELS_URL?.trim() || DEFAULT_CATALOG_SOURCE).replace(/\/+$/, "");
    const expectedOrigin = new URL(sourceBase).origin;
    const catalogUrl = sourceBase + CATALOG_PATH;
    const guard = await kernel.checkGuard({ kind: "net.fetch", target: catalogUrl });
    if (guard.decision === "deny") {
      process.stderr.write(`hzcode models refresh: egress denied — ${guard.reason ?? "net.fetch"}\n`);
      return 1;
    }
    // Explicit user invocation of `hzcode models refresh` consents to an `ask` on the configured catalog URL (DEF-18);
    // explicit `deny` egress policies remain hard-blocked above.
    const prev = readCatalogCache();
    try {
      const fetched = await fetchLiveCatalog(sourceBase, {
        etag: force ? undefined : prev?.meta.etag,
        assertNetFetch: (url) => {
          if (new URL(url).origin !== expectedOrigin) throw new Error("unexpected catalog URL");
        },
      });
      if (!force && fetched.notModified) {
        process.stdout.write(`models cache unchanged (304) at ${catalogCachePath()}\n`);
        for (const block of modelsRefreshPublication({ providerCount: prev?.meta.providerCount ?? 0, unchanged: true })) process.stdout.write(`${block}\n`);
        return 0;
      }
      if (!force && fetched.digest !== undefined && fetched.digest === prev?.meta.digest) {
        process.stdout.write(`models cache unchanged (same digest) at ${catalogCachePath()}\n`);
        for (const block of modelsRefreshPublication({ providerCount: prev?.meta.providerCount ?? 0, unchanged: true })) process.stdout.write(`${block}\n`);
        return 0;
      }
      // Under-admission (ruling 576): Guard fs.write on the user catalog cache.
      const cacheTarget = catalogCachePath();
      const writeGuard = await kernel.checkGuard({ kind: "fs.write", target: cacheTarget });
      if (writeGuard.decision === "deny") {
        process.stderr.write(
          `hzcode models refresh: cache write denied — ${writeGuard.reason ?? "fs.write"}\n`,
        );
        return 1;
      }
      // Explicit user invocation of `hzcode models refresh` consents to writing its own user cache file on `ask` (DEF-18).
      // Ruling 1377: cache lands via kernel OwnerLog home route when trusted.
      const file =
        kernel.mode === "trusted" && effectHostKernelMode(process.env) !== "off"
          ? await writeCatalogCacheViaKernel(kernel, fetched.catalog, {
              fetchedAt: new Date().toISOString(),
              source: sourceBase,
              etag: fetched.etag,
              digest: fetched.digest,
            })
          : writeCatalogCache(fetched.catalog, {
              fetchedAt: new Date().toISOString(),
              source: sourceBase,
              etag: fetched.etag,
              digest: fetched.digest,
            });
      const n = Object.keys(fetched.catalog.providers).length;
      const diffLine = prev !== undefined ? summarizeCatalogDiff(prev.catalog, fetched.catalog) : undefined;
      process.stdout.write(
        `models cache updated: ${n} providers → ${file}${diffLine !== undefined ? `\ncatalog diff: ${diffLine}` : ""}\n`,
      );
      for (const block of modelsRefreshPublication({ providerCount: n, unchanged: false })) {
        process.stdout.write(`${block}\n`);
      }
      return 0;
    } catch (err) {
      process.stderr.write(`hzcode models refresh: ${errorMessage(err)}\n`);
      return 1;
    }
  } finally {
    await kernel.close().catch(() => undefined);
  }
}

/** `hzcode mcp [list|--help] [--workspace <path>]` — inspect configured MCP servers (DEF-15). */
async function runMcpCommand(args: string[]): Promise<number> {
  const sub = args[0];
  if (sub === "--help" || sub === "-h") {
    process.stdout.write("usage: hzcode mcp list [--workspace <path>]\n");
    return 0;
  }
  if (sub !== undefined && sub !== "list" && !sub.startsWith("-")) {
    process.stderr.write(`hzcode mcp: unknown subcommand ${sub}\nusage: hzcode mcp list [--workspace <path>]\n`);
    return 2;
  }
  let workspace = process.cwd();
  for (let i = sub === "list" ? 1 : 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? "");
    if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: hzcode mcp list [--workspace <path>]\n");
      return 0;
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice("--workspace=".length) : args[i + 1];
      if (!value || (!arg.includes("=") && String(value).startsWith("-"))) {
        process.stderr.write("hzcode mcp list: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = path.resolve(value);
    } else {
      process.stderr.write(`hzcode mcp list: unknown option ${arg}\nusage: hzcode mcp list [--workspace <path>]\n`);
      return 2;
    }
  }
  const cfg = loadConfig(process.env);
  const servers = cfg.mcp?.servers ?? [];
  if (servers.length === 0) {
    process.stdout.write(`no MCP servers configured for ${workspace} (add servers in ~/.config/horizon/config.json or .hz/mcp.json)\n`);
    return 0;
  }
  for (const srv of servers) {
    const kind = srv.url ? "http" : "stdio";
    const target = srv.command ? [srv.command, ...(srv.args ?? [])].join(" ") : (srv.url ?? "(configured)");
    process.stdout.write(`${srv.id}\t${kind}\t${target}\n`);
  }
  return 0;
}

/** `hzcode suggest [task...]` — one model turn, print a command, never run it (T-16). */
async function runSuggestCommand(args: string[]): Promise<number> {
  let workspace = process.cwd();
  let mock = false;
  const parts: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: hzcode suggest [--workspace <path>] [task...]\n");
      return 0;
    } else if (arg === "--mock") {
      if (process.env.HZ_ALLOW_MOCK_PROVIDER !== "1") {
        process.stderr.write("hzcode: suggest: --mock is disabled (set HZ_ALLOW_MOCK_PROVIDER=1 for tests)\n");
        return 2;
      }
      mock = true;
    } else if (arg === "--workspace" && args[i + 1] !== undefined) workspace = args[(i += 1)];
    else if (arg.startsWith("--")) {
      process.stderr.write(`hzcode: suggest: unknown option ${arg}\nusage: hzcode suggest [--workspace <path>] [task...]\n`);
      return 2;
    } else parts.push(arg);
  }
  workspace = path.resolve(workspace);
  if (parts.join(" ").trim() === "" && !process.stdin.isTTY) {
    try {
      parts.push((await Bun.stdin.text()).trim());
    } catch {
      /* no stdin */
    }
  }
  const request = parts.join(" ").trim();
  if (request === "") {
    process.stderr.write("hzcode: suggest: give a task on the command line or stdin\n");
    return 2;
  }
  const mod = core as unknown as CoreModule;
  const createRuntime = typeof mod.createRuntime === "function" ? mod.createRuntime : mod?.default?.createRuntime;
  if (typeof createRuntime !== "function") {
    process.stderr.write("hzcode: the runtime is missing from this build (app/src/core)\n");
    return 1;
  }
  let runtime: Runtime;
  try {
    runtime = await createRuntime({ workspace, mock, permissionMode: "default" });
  } catch (err) {
    process.stderr.write(`hzcode: suggest: ${errorMessage(err)}\n`);
    return 1;
  }
  try {
    const ui = createApprovalUi(false);
    ui.runtime = runtime;
    installApprovalHandler(ui);
    installAskUserHandler(ui);
    const { cleanSuggestedCommand, suggestPrompt } = await import("./core/suggest");
    const res = await runtime.send(suggestPrompt(request), { onEvent: () => {} });
    const line = cleanSuggestedCommand(res.text);
    if (res.aborted || line === "") {
      process.stderr.write("hzcode: suggest: no command was produced\n");
      return 1;
    }
    process.stdout.write(line + "\n");
    return 0;
  } finally {
    try {
      await runtime.close();
    } catch {
      /* closing */
    }
  }
}

/** `hzcode commit [--preview] [--receipt] [--attribute-*] [--workspace <path>] [context...]` (T-16). */
async function runCommitCommand(rawArgs: string[]): Promise<number> {
  const { appendAttributionToMessage, resolveCommitAttribution } = await import("./core/commit-attribution");
  const {
    commitCommand,
    commitMessageModels,
    commitPrompt,
    formatCommitModelFallbackNotices,
    generateCommitMessageWithModelFallback,
    latestCommitConversationExcerpt,
    resolveCommitWeakModelFor,
    stagedDiff,
    withReceiptTrailer,
  } = await import("./core/commit");
  let attribution: CommitAttribution;
  let args: string[];
  let conflicts: AttributionCell[] = [];
  try {
    const resolved = resolveCommitAttribution(rawArgs);
    ({ attribution, rest: args, conflicts } = resolved);
  } catch (err) {
    process.stderr.write(`hzcode: commit: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  // E-2: surface resolved CLI-over-env conflicts so provenance stays reviewable.
  for (const cell of conflicts) {
    process.stderr.write(
      `hzcode: commit: attribution conflict for ${cell.trailer}: CLI value overrides ${cell.envKey}=${cell.envValue}\n`,
    );
  }
  let preview = false;
  let receipt = false;
  let agentOnly = false;
  let workspace = process.cwd();
  let mock = false;
  const context: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "usage: hzcode commit [--preview] [--receipt] [--agent-only] [--workspace <path>] [context...]\n" +
          "  draft a commit message for the staged diff and commit it\n" +
          "  --agent-only: commit only agent-attributed files via the kernel git.commit route (context words are the message; no message previews)\n",
      );
      return 0;
    } else if (arg === "--preview") preview = true;
    else if (arg === "--receipt") receipt = true;
    else if (arg === "--agent-only") agentOnly = true;
    else if (arg === "--mock") {
      if (process.env.HZ_ALLOW_MOCK_PROVIDER !== "1") {
        process.stderr.write("hzcode: commit: --mock is disabled (set HZ_ALLOW_MOCK_PROVIDER=1 for tests)\n");
        return 2;
      }
      mock = true;
    } else if (arg === "--workspace" && args[i + 1] !== undefined) workspace = args[(i += 1)];
    else if (arg.startsWith("--")) {
      process.stderr.write(
        `hzcode: commit: unknown option ${arg}\nusage: hzcode commit [--preview] [--receipt] [--agent-only] [--attribute-coauthor <email>] [context...]\n`,
      );
      return 2;
    } else context.push(arg);
  }
  workspace = path.resolve(workspace);
  // Ruling **1311**: --agent-only commits just the journal-attributed files
  // through the kernel git.commit route (1304); context words are the
  // message (attribution trailers still apply). No message previews instead
  // of drafting — model drafting stays the staged-diff path below.
  if (agentOnly) {
    const { previewSelectiveCommitForWorkspace, formatSelectiveCommitPreview } = await import(
      "./core/selective-commit-preview"
    );
    const selectivePreview = previewSelectiveCommitForWorkspace(workspace);
    const explicitMessage = appendAttributionToMessage(context.join(" ").trim(), attribution).trim();
    if (preview || explicitMessage === "") {
      process.stdout.write(`${formatSelectiveCommitPreview(selectivePreview)}\n`);
      return 0;
    }
    if (selectivePreview.wouldCommitCount === 0) {
      process.stderr.write("hzcode: commit: --agent-only: no agent-only changes to commit\n");
      return 1;
    }
    if (receipt) {
      process.stderr.write("hzcode: commit: --receipt trailer not applied on the --agent-only path\n");
    }
    const kernel = new KernelClient({ workspace });
    try {
      await kernel.start();
      const { tryKernelSelectiveCommitRoute } = await import("./core/selective-commit-route");
      const { cliApproveFromStdin } = await import("./core/cli-approve");
      const outcome = await tryKernelSelectiveCommitRoute(
        kernel,
        workspace,
        "cli-commit",
        `cli-commit-${Date.now()}`,
        selectivePreview,
        explicitMessage,
        { approve: cliApproveFromStdin },
      );
      if (!outcome.ok) {
        process.stderr.write(`hzcode: commit: refused — ${outcome.error ?? "unknown"}\n`);
        return 1;
      }
      process.stdout.write(`committed ${outcome.commitSha ?? "?"} (${outcome.committedFiles?.join(", ") ?? ""})\n`);
      return 0;
    } finally {
      await kernel.close().catch(() => undefined);
    }
  }
  const staged = stagedDiff(workspace);
  if ("error" in staged) {
    process.stderr.write(`hzcode: commit: ${staged.error}\n`);
    return 1;
  }
  if (staged.diff.trim() === "") {
    process.stderr.write("hzcode: commit: nothing is staged (git add something first)\n");
    return 1;
  }
  // Load before createRuntime: a fresh commit session would otherwise become latest.
  const conversationExcerpt = latestCommitConversationExcerpt(workspace);
  const mod = core as unknown as CoreModule;
  const createRuntime = typeof mod.createRuntime === "function" ? mod.createRuntime : mod?.default?.createRuntime;
  if (typeof createRuntime !== "function") {
    process.stderr.write("hzcode: the runtime is missing from this build (app/src/core)\n");
    return 1;
  }
  let runtime: Runtime;
  try {
    runtime = await createRuntime({ workspace, mock, permissionMode: "default" });
  } catch (err) {
    process.stderr.write(`\u26a0 could not start a session: ${errorMessage(err)}\n`);
    return 1;
  }
  const extras = runtime as Runtime & {
    runGuardedShell?: (command: string) => Promise<{ ok: boolean; output: string }>;
    receiptHead?: () => string | undefined;
    setModel?: (model: string) => string;
  };
  try {
    const ui = createApprovalUi(Boolean(process.stdin.isTTY));
    ui.runtime = runtime;
    installApprovalHandler(ui);
    installAskUserHandler(ui);
    // E-3 reduced (ruling 480): weak-model-first then main on token/context limit.
    const prompt = commitPrompt(staged.diff, staged.truncated, context.join(" "), conversationExcerpt);
    // E-3: HZ_WEAK_MODEL overrides the packaged default weak-model map.
    const models = commitMessageModels(runtime.model, resolveCommitWeakModelFor(runtime.model));
    const catalog = loadCatalog();
    const providerName = runtime.providerName;
    const drafted = await generateCommitMessageWithModelFallback({
      models,
      prompt,
      windowForModel: (model) => catalogWindow(providerName, model, catalog) ?? windowForModel(model),
      attempt: async (model) => {
        if (runtime.model !== model) {
          if (typeof extras.setModel !== "function") {
            return {
              text: "",
              errorText: `cannot switch to model ${model} (setModel unavailable)`,
            };
          }
          extras.setModel(model);
        }
        let failureCode: ProviderFailureCode | undefined;
        let errorText = "";
        const res = await runtime.send(prompt, {
          onEvent: (ev) => {
            if (ev.type === "error") {
              if (ev.code !== undefined) failureCode = ev.code;
              errorText = errorText === "" ? ev.message : `${errorText}\n${ev.message}`;
            }
          },
        });
        return {
          text: res.text,
          aborted: res.aborted,
          failureCode,
          errorText,
          exitDetail: res.exit?.detail,
        };
      },
    });
    for (const notice of formatCommitModelFallbackNotices(drafted)) {
      process.stderr.write(`hzcode: ${notice}\n`);
    }
    if ("error" in drafted) {
      process.stderr.write(`hzcode: commit: ${drafted.error}\n`);
      return 1;
    }
    let message = appendAttributionToMessage(drafted.message, attribution);
    // The head named in the trailer is the chain as it stands when the commit
    // is made; the commit's own receipt comes after it.
    const head = receipt ? extras.receiptHead?.() : undefined;
    const finalMessage = withReceiptTrailer(message, head);
    if (receipt && head === undefined) process.stderr.write("hzcode: commit: no receipt chain head yet; no trailer added\n");
    if (preview) {
      process.stdout.write(finalMessage + "\n");
      return 0;
    }
    if (typeof extras.runGuardedShell !== "function") {
      process.stderr.write("hzcode: commit: this build cannot run a guarded command\n");
      return 1;
    }
    const out = await extras.runGuardedShell(commitCommand(finalMessage));
    process.stdout.write(out.output.trim() + "\n");
    return out.ok ? 0 : 1;
  } finally {
    try {
      await runtime.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * G-1 hidden worker entry. Re-exec'd detached by `spawnDetachedReviewFork`.
 * Reads the closed NDJSON job, rebuilds a provider from the workspace config,
 * and settles the parent's spend reservation via a file-backed SpendLedger.
 * Failures are swallowed (exit 0) — a fork must never fail a turn it already
 * finished. No shell-net egress enforcement is claimed.
 */
async function runReviewForkWorkerEntry(jobPath: string): Promise<number> {
  try {
    const raw = fs.readFileSync(jobPath, "utf8");
    const job = decodeReviewForkWorkerJob(raw);
    if (job === undefined) return 0;
    const rawLimitUsd = (process.env.HZ_SPEND_LIMIT_USD ?? "").trim();
    const parsedLimitUsd = rawLimitUsd !== "" ? Number(rawLimitUsd) : Number.NaN;
    const limitMicroUsd =
      Number.isFinite(parsedLimitUsd) && parsedLimitUsd > 0 ? Math.round(parsedLimitUsd * 1_000_000) : 0;
    // Under-admission (ruling 583): Guard before durable spend.json mutate.
    if (limitMicroUsd > 0) {
      const spendRefused = await admitSpendLedgerWrite(job.workspace);
      if (spendRefused !== undefined) return 0;
    }
    const ledger = new SpendLedger(job.workspace, {
      limitMicroUsd: limitMicroUsd > 0 ? limitMicroUsd : undefined,
    });
    const config = cliConfig(job.workspace, {
      workspace: job.workspace,
      continueSession: false,
      mock: false,
      help: false,
      version: false,
      print: false,
      listModels: false,
      showPrompts: false,
      showRepoMap: false,
      reviewFork: false,
      allowUntrusted: false,
      errors: [],
    });
    // Ruling **1314**: review-fork OAuth refreshes land via a dedicated
    // kernel client under EffectHost-on (worker has no runtime of its own).
    const kernel =
      effectHostKernelMode(process.env) !== "off" ? new KernelClient({ workspace: job.workspace }) : undefined;
    try {
      if (kernel !== undefined) await kernel.start();
      const provider = makeProvider({ ...config, model: job.model }, { kernel });
      await runReviewForkWorker(job, { provider, spend: ledger });
    } finally {
      await kernel?.close().catch(() => undefined);
    }
    fs.rmSync(jobPath, { force: true });
  } catch {
    /* a detached worker must never surface an error into a finished turn */
  }
  return 0;
}

/** `hzcode web [--port <n>] [--workspace <dir>]` — local read-only 127.0.0.1 viewer. */
async function runWebCommand(args: string[]): Promise<number> {
  let port = 3847;
  let workspace = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? "");
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "usage: hzcode web [--port <n>] [--workspace <dir>]\n" +
          "  starts a read-only local receipt/diff/timeline viewer bound strictly to 127.0.0.1\n",
      );
      return 0;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const raw = arg.includes("=") ? arg.slice("--port=".length) : args[i + 1];
      const parsed = raw !== undefined ? Number(raw) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        process.stderr.write("hzcode web: --port must be an integer between 0 and 65535\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      port = parsed;
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice("--workspace=".length) : args[i + 1];
      if (value === undefined || value === "" || (!arg.includes("=") && String(value).startsWith("-"))) {
        process.stderr.write("hzcode web: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = path.resolve(value);
    } else {
      process.stderr.write(`hzcode web: unknown argument ${arg}\nusage: hzcode web [--port <n>] [--workspace <dir>]\n`);
      return 2;
    }
  }
  workspace = path.resolve(workspace);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    process.stderr.write(`hzcode web: not a folder: ${workspace}\n`);
    return 2;
  }
  const handle = (await import("./core/web-viewer")).startWebViewer({ workspace, port });
  process.stdout.write(`hzcode web viewer listening on ${handle.url} (127.0.0.1 only, read-only; Ctrl+C to stop)\n`);
  await new Promise<void>((resolve) => {
    const onStop = () => {
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
      resolve();
    };
    process.on("SIGINT", onStop);
    process.on("SIGTERM", onStop);
  });
  handle.close();
  return 0;
}

/** `hzcode share [sessionId] [--out <file>] [--workspace <dir>]` — offline HTML replay export. */
async function runShareCommand(args: string[]): Promise<number> {
  let sessionId: string | undefined;
  let outPath: string | undefined;
  let workspace = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? "");
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "usage: hzcode share [sessionId] [--out <file>] [--workspace <dir>]\n" +
          "  exports a sanitized, offline-viewable HTML session replay\n",
      );
      return 0;
    } else if (arg === "--out" || arg === "-o" || arg.startsWith("--out=")) {
      const value = arg.includes("=") ? arg.slice("--out=".length) : args[i + 1];
      if (value === undefined || value === "" || (!arg.includes("=") && String(value).startsWith("-"))) {
        process.stderr.write("hzcode share: --out needs a file path\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      outPath = path.resolve(value);
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg.includes("=") ? arg.slice("--workspace=".length) : args[i + 1];
      if (value === undefined || value === "" || (!arg.includes("=") && String(value).startsWith("-"))) {
        process.stderr.write("hzcode share: --workspace needs a folder\n");
        return 2;
      }
      if (!arg.includes("=")) i += 1;
      workspace = path.resolve(value);
    } else if (arg.startsWith("-")) {
      process.stderr.write(
        `hzcode share: unknown argument ${arg}\nusage: hzcode share [sessionId] [--out <file>] [--workspace <dir>]\n`,
      );
      return 2;
    } else if (sessionId === undefined) {
      sessionId = arg;
    } else {
      process.stderr.write(
        `hzcode share: unexpected argument ${arg}\nusage: hzcode share [sessionId] [--out <file>] [--workspace <dir>]\n`,
      );
      return 2;
    }
  }
  workspace = path.resolve(workspace);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    process.stderr.write(`hzcode share: not a folder: ${workspace}\n`);
    return 2;
  }
  try {
    const preview = (await import("./core/session-replay")).exportSessionReplayHtml({ workspace, sessionId });
    const targetFile = outPath ?? path.join(stateRoot(workspace), "exports", `replay-${preview.sessionId}.html`);
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    // Ruling 1160: under EffectHost-on prefer OwnerLog fs.write (parity with grow CLI **1157**+);
    // never fall through to ambient Bun writeFileSync when EffectHost is on.
    if (effectHostKernelMode(process.env) !== "off") {
      const rel = path.relative(workspace, targetFile);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        process.stderr.write(
          "hzcode share: refused — --out outside workspace cannot ambient Bun-write under EffectHost\n",
        );
        return 1;
      }
      const writeArgs: Record<string, unknown> = { path: rel, content: preview.html };
      const kernel = new KernelClient({ workspace });
      try {
        await kernel.start();
        const routed = await tryKernelWriteRoute(
          kernel,
          workspace,
          `share:${preview.sessionId}`,
          newId(),
          writeArgs,
        );
        if (routed?.result.ok !== true) {
          const reason =
            effectHostUiCliMutationRefusal("write", writeArgs) ??
            routed?.result.error ??
            routed?.result.output ??
            "[effect-host-kernel] hzcode share refused: kernel write route unavailable; ambient Bun blocked under EffectHost";
          process.stderr.write(`hzcode share: ${reason}\n`);
          return 1;
        }
      } finally {
        await kernel.close().catch(() => undefined);
      }
    } else {
      // P0-3/1049: Bun R170 fence when share replay HTML lands under workspace state (EffectHost off only).
      withEffectR170BunMutationFenceSyncForStateFile(targetFile, () => {
        fs.writeFileSync(targetFile, preview.html, "utf8");
      });
    }
    process.stdout.write(
      `exported session replay (${preview.turnCount} turns, ${preview.receiptCount} receipts) → ${targetFile}\n`,
    );
    return 0;
  } catch (err) {
    process.stderr.write(`hzcode share: ${errorMessage(err)}\n`);
    return 1;
  }
}

export async function main(): Promise<number> {
  // G-1: the hidden detached-worker subcommand is dispatched before every other
  // path (including the user-env trust check) — it is an internal, file-driven
  // worker, never a user-facing command.
  const argv = process.argv.slice(2);
  if (argv[0] === REVIEW_FORK_WORKER_SUBCOMMAND) {
    return runReviewForkWorkerEntry(argv[1] ?? "");
  }
  // The trust boundary is decided by the USER environment, never by a file a
  // cloned workspace can ship. Bun's auto-loaded `.env` is disabled by the
  // launcher (`bin/hzcode --no-env-file`); the only env file read here is the
  // user-owned, 0600 `<user config dir>/env`, outside the workspace. Explicit
  // environment variables always win over that file.
  const userEnv = loadUserEnvFile({ workspace: process.cwd() });
  if (userEnv.skipped !== undefined) {
    process.stderr.write(`hzcode: ignoring ${userEnv.path}: ${userEnv.skipped}\n`);
  } else {
    const trustKeys = new Set([
      "HZ_KERNEL_BIN",
      "HZ_KERNEL_SHA256",
      "HZ_KERNEL_PIN",
      "HZ_BASE_URL",
      "HZ_PROVIDER",
      "HZ_ANCHOR_KEY",
      "HZ_SANDBOX_EXEC",
    ]);
    const trustLoaded = userEnv.loaded.filter((key) => trustKeys.has(key));
    if (trustLoaded.length > 0) {
      process.stderr.write(
        `hzcode: ${userEnv.path} set ${trustLoaded.join(", ")} (trust-boundary settings come from the user environment; a workspace .env is never read)\n`,
      );
    }
  }

  // Subcommand dispatch happens before the chat-first arg parse so no existing
  // flag behaviour changes: `serve` is additive, everything else is unchanged.
  const envTuiMode = process.env.HZ_TUI_MODE?.trim().toLowerCase() ?? "";
  const explicitStudioFlag = process.argv.includes("--studio");
  const rawArgs = process.argv.slice(2).filter((a) => a !== "--studio");
  if (rawArgs[0] === "commit") return runCommitCommand(rawArgs.slice(1));
  if (rawArgs[0] === "suggest") return runSuggestCommand(rawArgs.slice(1));
  if (rawArgs[0] === "models") return runModelsCommand(rawArgs.slice(1));
  if (rawArgs[0] === "mcp") return runMcpCommand(rawArgs.slice(1));
  if (rawArgs[0] === "login" || rawArgs[0] === "logout" || rawArgs[0] === "auth") return runLoginCommand(rawArgs);
  if (rawArgs[0] === "config") return await runConfigCommand(rawArgs.slice(1));
  if (rawArgs[0] === "keybind") return runKeybindCommand(rawArgs.slice(1));
  if (rawArgs[0] === "tui") return runTuiCommand(rawArgs.slice(1));
  if (rawArgs[0] === "doctor") return runDoctorCommand(rawArgs.slice(1));
  if (rawArgs[0] === "tasks") return runTasksCommand(rawArgs.slice(1));
  if (rawArgs[0] === "receipt") return runReceiptCommand(rawArgs.slice(1));
  if (rawArgs[0] === "effect") return runEffectCommand(rawArgs.slice(1));
  if (rawArgs[0] === "session") return await runSessionCommand(rawArgs.slice(1));
  if (rawArgs[0] === "daemon") {
    const { startDaemonServer } = await import("./core/daemon-server");
    const dArgs = rawArgs.slice(1);
    let port = 4096;
    let host = "127.0.0.1";
    for (let i = 0; i < dArgs.length; i += 1) {
      if (dArgs[i] === "--port" && dArgs[i + 1]) {
        const parsed = Number(dArgs[(i += 1)]);
        if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) port = parsed;
      } else if (dArgs[i] === "--host" && dArgs[i + 1]) {
        host = dArgs[(i += 1)]!;
      }
    }
    const handle = startDaemonServer({ port, host, version: VERSION, workspace: process.cwd() });
    process.stdout.write(
      `hzcode daemon listening on ${handle.url} (ws: ${handle.wsUrl})\nAuthorization: Bearer ${handle.token}\n`,
    );
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => {
        handle.stop();
        resolve();
      });
      process.once("SIGTERM", () => {
        handle.stop();
        resolve();
      });
    });
    return 0;
  }
  if (rawArgs[0] === "serve") {
    const serveOpts = parseArgs(rawArgs.slice(1));
    if (serveOpts.errors.length > 0) {
      for (const message of serveOpts.errors) process.stderr.write(`hzcode: ${message}\n`);
      process.stderr.write("try 'hzcode --help'\n");
      return 2;
    }
    const serveWorkspace = path.resolve(serveOpts.workspace);
    try {
      if (!fs.existsSync(serveWorkspace) || !fs.statSync(serveWorkspace).isDirectory()) {
        process.stderr.write(`hzcode: not a folder: ${serveWorkspace}\n`);
        return 2;
      }
    } catch (err) {
      process.stderr.write(`hzcode: cannot use ${serveWorkspace}: ${errorMessage(err)}\n`);
      return 2;
    }
    if (serveOpts.provider !== undefined && !serveOpts.mock) {
      process.env.HZ_PROVIDER = serveOpts.provider;
    }
    return runServe(serveOpts, serveWorkspace);
  }
  if (rawArgs[0] === "acp") {
    const acpRaw = rawArgs.slice(1);
    const wantsHttp = acpRaw.includes("--http");
    let acpHost = "127.0.0.1";
    let acpPort = 0;
    const filteredAcpArgs: string[] = [];
    for (let i = 0; i < acpRaw.length; i += 1) {
      const tok = acpRaw[i]!;
      if (tok === "--http") continue;
      if (tok === "--host" && acpRaw[i + 1]) {
        acpHost = acpRaw[++i]!;
        continue;
      }
      if (tok === "--port" && acpRaw[i + 1]) {
        const parsedPort = Number(acpRaw[++i]);
        if (Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535) acpPort = parsedPort;
        continue;
      }
      filteredAcpArgs.push(tok);
    }
    const acpOpts = parseArgs(filteredAcpArgs);
    if (acpOpts.errors.length > 0) {
      for (const message of acpOpts.errors) process.stderr.write(`hzcode: ${message}\n`);
      return 2;
    }
    const acpWorkspace = path.resolve(acpOpts.workspace);
    try {
      if (!fs.existsSync(acpWorkspace) || !fs.statSync(acpWorkspace).isDirectory()) {
        process.stderr.write(`hzcode: not a folder: ${acpWorkspace}\n`);
        return 2;
      }
    } catch (err) {
      process.stderr.write(`hzcode: cannot use ${acpWorkspace}: ${errorMessage(err)}\n`);
      return 2;
    }
    if (acpOpts.provider !== undefined && !acpOpts.mock) {
      process.env.HZ_PROVIDER = acpOpts.provider;
    }
    if (wantsHttp) {
      const { startAcpServer } = await import("./core/acp-server");
      const srv = startAcpServer({ host: acpHost, port: acpPort, cwd: acpWorkspace });
      process.stderr.write(`hzcode acp: HTTP/SSE ACP v2 server on ${srv.url} (workspace ${acpWorkspace})\n`);
      await new Promise<void>((resolve) => {
        const stop = () => {
          srv.close();
          resolve();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return 0;
    }
    return runAcp(acpOpts, acpWorkspace);
  }
  if (rawArgs[0] === "h2h") return await runH2hCommand(rawArgs.slice(1));
  if (rawArgs[0] === "verify-artifact") return await runVerifyArtifactCommand(rawArgs.slice(1));
  if (rawArgs[0] === "web") return await runWebCommand(rawArgs.slice(1));
  if (rawArgs[0] === "share") return await runShareCommand(rawArgs.slice(1));

  const opts = parseArgs(rawArgs);

  if (opts.errors.length > 0) {
    for (const message of opts.errors) process.stderr.write(`hzcode: ${message}\n`);
    process.stderr.write("try 'hzcode --help'\n");
    return 2;
  }
  if (opts.outputFormat !== undefined && !opts.print) {
    process.stderr.write("hzcode: --output-format needs -p\n");
    return 2;
  }
  if (opts.help) {
    process.stdout.write(HELP + "\n");
    return 0;
  }
  if (opts.version) {
    process.stdout.write(`hzcode ${VERSION}\n`);
    return 0;
  }

  const workspace = path.resolve(opts.workspace);
  // `hzcode run <name> [args]` runs a .hz/commands file as a print-mode turn.
  // It only applies when such a command exists, so "run the tests" stays chat.
  const runMatch = !opts.print ? /^run\s+(\S+)(?:\s+([\s\S]*))?$/.exec(opts.initialMessage ?? "") : null;
  if (runMatch && resolveCommandForMessage(workspace, "/" + runMatch[1])) {
    opts.print = true;
    opts.printText = `/${runMatch[1]} ${runMatch[2] ?? ""}`.trim();
    opts.initialMessage = undefined;
  }
  try {
    if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
      process.stderr.write(`hzcode: not a folder: ${workspace}\n`);
      return 2;
    }
  } catch (err) {
    process.stderr.write(`hzcode: cannot use ${workspace}: ${errorMessage(err)}\n`);
    return 2;
  }

  if (opts.worktree !== undefined) {
    return runWorktreeBootstrap(opts, workspace);
  }

  // I-4 / ruling 468: opt-in local analytics before any runtime or one-shot dump.
  applyAnalyticsLogCliFlag(process.env, opts.analyticsLog);

  // G-1: `--review-fork` (and `grow --review-fork`) set the same two env gates
  // the post-turn hook reads; `HZ_REVIEW_FORK=1` alone still honours the original
  // awaited path, the CLI opts into the detached worker as well.
  if (opts.reviewFork) {
    process.env.HZ_REVIEW_FORK = "1";
    process.env.HZ_REVIEW_FORK_DETACHED = "1";
    await appendAnalyticsEvent({ workspace, event: "cli.flag", flag: "review-fork" });
  }

  if (opts.showPrompts) {
    const { buildShowPromptsRequest, renderShowPrompts, showPromptsPublication } = await import("./core/show-prompts");
    const config = cliConfig(workspace, opts);
    const request = buildShowPromptsRequest({ workspace, config, model: config.model });
    process.stdout.write(renderShowPrompts(request));
    // H-7 (ruling 619): emit contracted tools/messages/maxTokens/system chars.
    for (const block of showPromptsPublication(request)) {
      process.stdout.write(`${block}\n`);
    }
    await appendAnalyticsEvent({ workspace, event: "cli.flag", flag: "show-prompts" });
    return 0;
  }

  if (opts.showRepoMap) {
    const { buildShowRepoMapResult, showRepoMapPublication } = await import("./core/show-repo-map");
    const shown = buildShowRepoMapResult({ workspace });
    process.stdout.write(shown.text);
    // H-7 (ruling 618): emit contracted empty/budget/chars after the map body.
    for (const block of showRepoMapPublication({
      empty: shown.empty,
      budgetTokens: shown.budgetTokens,
      mapChars: shown.mapChars,
    })) {
      process.stdout.write(`${block}\n`);
    }
    await appendAnalyticsEvent({ workspace, event: "cli.flag", flag: "show-repo-map" });
    return 0;
  }

  if (opts.listModels) {
    const config = cliConfig(workspace, opts);
    const catalog = loadCatalog(process.env);
    const provider = String(config.resolved?.name ?? config.provider);
    const ids = filterModelIds(modelIdsForProvider(provider, config, catalog), opts.listModelsFilter);
    if (ids.length === 0) {
      const hint = opts.listModelsFilter !== undefined && opts.listModelsFilter !== "" ? ` matching ${opts.listModelsFilter}` : "";
      process.stdout.write(`(no models for provider ${provider}${hint})\n`);
    } else {
      for (const id of ids) process.stdout.write(`${id}\n`);
    }
    for (const block of modelsListPublication({ listed: ids.length, provider })) {
      process.stdout.write(`${block}\n`);
    }
    return 0;
  }

  const config = cliConfig(workspace, opts);
  const catalog = loadCatalog(process.env);
  const provider = String(config.resolved?.name ?? config.provider);
  if (!isKnownModel(provider, config.model, config, catalog)) {
    const pool = modelIdsForProvider(provider, config, catalog);
    const suggestions = suggestModelIds(
      config.model,
      pool.length > 0 ? pool : allCatalogModelIds(config, catalog),
    );
    process.stderr.write(`hzcode: ${formatDidYouMean(config.model, suggestions)}\n`);
    return 2;
  }

  // A human is attached when they typed into a terminal; a pipe is a script.
  // -p is always a script: never a chat bar, never an approval prompt.
  const interactive = !opts.print && Boolean(process.stdin.isTTY);
  // HorizonCode-style non-blocking ETag/SHA-256 catalog refresh on interactive boot
  // (respects HZ_DISABLE_MODELS_FETCH=1, HZ_MODELS_PATH, and 5-minute TTL).
  if (interactive) {
    triggerBootCatalogRefresh({ env: process.env });
  }

  // I-8 / ruling 509 + residual: first-run onboarding. A human in a genuinely
  // fresh, unconfigured state gets a short pointer to login / model discovery /
  // the zero-config mock. It is opt-outable, prints nothing when a key or model
  // is already configured (banner/help stay byte-identical), and is never
  // computed for a pipe or -p run. The seen-once marker makes both scrollback
  // and fullscreen show it only on the first interactive run in a workspace.
  const shouldShowOnboarding = interactive && needsOnboarding(config) && !hasSeenOnboarding(workspace);
  const onboardingNotice = shouldShowOnboarding ? onboardingNoticeLines() : undefined;
  if (shouldShowOnboarding) void markOnboardingSeen(workspace);

  const screenMode = resolveTuiScreenMode(process.env as Record<string, string | undefined>, opts.tuiScreenMode);
  let printPrompt = "";
  if (opts.print) {
    printPrompt = [opts.printText, opts.initialMessage].filter((x) => x !== undefined && x !== "").join(" ");
    if (printPrompt.trim() === "" && !process.stdin.isTTY) {
      try {
        printPrompt = await Bun.stdin.text();
      } catch {
        printPrompt = "";
      }
    }
    if (printPrompt.trim() === "") {
      process.stderr.write("hzcode: -p needs a prompt (as text or on stdin)\n");
      return 2;
    }
  }

  const mod = core as unknown as CoreModule;
  const createRuntime = typeof mod.createRuntime === "function" ? mod.createRuntime : mod?.default?.createRuntime;
  if (typeof createRuntime !== "function") {
    process.stderr.write("hzcode: the runtime is missing from this build (app/src/core)\n");
    return 1;
  }

  if (opts.provider !== undefined && opts.provider.trim() !== "") {
    process.env.HZ_PROVIDER = opts.provider.trim();
  }
  if (opts.mock && opts.model === undefined) {
    delete process.env.HZ_MODEL;
  }

  let runtime: Runtime;
  try {
    runtime = await createRuntime({
      workspace,
      model: opts.model,
      continueSession: opts.continueSession,
      sessionId: opts.sessionId,
      restoreFromTranscript: opts.restoreFromTranscript,
      mock: opts.mock,
      budget: opts.budget,
      permissionMode: opts.permissionMode,
      allowUntrusted: opts.allowUntrusted,
    });
  } catch (err) {
    process.stderr.write(`\u26a0 could not start a session: ${errorMessage(err)}\n`);
    process.stderr.write("  (the runtime lives in app/src/core \u2014 nothing else is needed to start chatting)\n");
    return 1;
  }

  // A non-default mode is never silent: -p and pipes get one stderr line (the
  // chat shows a badge and its own notice).
  const startMode = (runtime as { permissionMode?: () => PermissionMode }).permissionMode?.call(runtime);
  if (!interactive && startMode !== undefined && startMode !== "default") {
    process.stderr.write(`hzcode: permission mode ${describeMode(startMode)}\n`);
  }
  if (!interactive && startMode === "accept-edits") {
    process.stderr.write(
      "hzcode: headless -p cannot prompt; sensitive paths (package.json, lockfiles, .env, hooks) still need approval — use bypass-permissions for full automation or pre-create manifests.\n",
    );
  }
  if (
    !interactive &&
    opts.permissionMode !== undefined &&
    opts.permissionMode !== "read-only" &&
    startMode === "read-only"
  ) {
    process.stderr.write(
      "hzcode: permission mode was narrowed to read-only (untrusted kernel or EffectHost policy — see session notice / hzcode doctor).\n",
    );
  }

  // Approvals: the guard asks, the chat surface answers (deny when nobody can).
  const ui = createApprovalUi(interactive);
  ui.runtime = runtime;
  if (!installApprovalHandler(ui)) {
    process.stderr.write("hzcode: this build has no approval hook \u2014 actions that need a yes will be refused\n");
  }
  installAskUserHandler(ui);

  // SIGTERM (and SIGINT outside interactive TUI) -> graceful shutdown with a
  // 10s teardown deadline, second-signal immediate exit, and 143/130 exit codes.
  // Non-interactive surfaces (runPrint/runHeadless) own SIGINT/SIGTERM/SIGHUP
  // so they can abort, settle the admission row and report the interruption.
  const signals = installSignalAndExitHandlers({
    handleSigint: false,
    handleSigterm: interactive,
    // The TUI owns SIGHUP too (restores the terminal, exits 129).
    handleSighup: interactive && Boolean(process.stdin.isTTY || process.stdout.isTTY),
    onShutdown: async () => {
      const done = trackTeardown("runtime.close");
      try {
        try {
          runtime.abort();
        } catch {
          /* nothing in flight */
        }
        await Promise.resolve(runtime.close()).catch(() => undefined);
      } finally {
        done();
      }
    },
  });

  const handoff = interactive ? consumeTuiHandoff(workspace) : undefined;
  if (handoff !== undefined && handoff.sessionId !== runtime.sessionId) {
    process.stderr.write(
      `hzcode: relaunch handoff targets session ${handoff.sessionId}; current is ${runtime.sessionId} (draft discarded)\n`,
    );
  }

  try {
    if (interactive) {
      const interactiveOpts = {
        runtime,
        workspace,
        version: VERSION,
        ui,
        initialMessage: opts.initialMessage,
        resumedDraft:
          handoff !== undefined && handoff.sessionId === runtime.sessionId ? handoff.draft : undefined,
        skipResumePickerOnStart:
          opts.continueSession || (opts.initialMessage !== undefined && opts.initialMessage.trim() !== ""),
        onboardingNotice,
      };
      const explicitNonStudioEnv =
        envTuiMode === "scrollback" ||
        envTuiMode === "minimal" ||
        envTuiMode === "fullscreen" ||
        envTuiMode === "full" ||
        envTuiMode === "alt" ||
        envTuiMode === "fullscreen-experimental" ||
        envTuiMode === "fullscreen_experimental";
      const useStudio =
        opts.studio === true ||
        explicitStudioFlag ||
        (opts.studio !== false && !isFullscreenChatMode(screenMode) && !explicitNonStudioEnv);
      if (useStudio) {
        const { runStudioTui } = await import("./tui/studio-tui");
        return signals.resolveExitCode(
          await runStudioTui(runtime, {
            version: VERSION,
            workspace,
            initialMessage: opts.initialMessage,
            approvalUi: ui,
          }),
        );
      }
      if (isFullscreenChatMode(screenMode)) {
        return signals.resolveExitCode(await runFullscreenExperimentalChat(interactiveOpts));
      }
      return signals.resolveExitCode(await runInteractive(interactiveOpts));
    }
    if (opts.print) {
      // `-p "/name args"` expands a custom command file; anything else is untouched.
      const custom = resolveCommandForMessage(workspace, printPrompt.trim());
      return signals.resolveExitCode(
        await runPrint({ runtime, prompt: custom ? custom.prompt : printPrompt.trim(), format: opts.outputFormat ?? "text" }),
      );
    }
    return signals.resolveExitCode(await runHeadless({ runtime, initialMessage: opts.initialMessage }));
  } finally {
    signals.dispose();
    try {
      await runtime.close();
    } catch {
      /* already closed */
    }
  }
}

if (import.meta.main) {
  // A closed pipe (`hzcode | head`) is not an error.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err && err.code === "EPIPE") process.exit(0);
  });

  void main().then(
    (code) => {
      const finalCode = code === 0 && typeof process.exitCode === "number" ? process.exitCode : code;
      process.exitCode = finalCode;
      void flushStreamsAndExit(finalCode);
    },
    (err) => {
      process.stderr.write(`hzcode: ${errorMessage(err)}\n`);
      process.exitCode = 1;
      void flushStreamsAndExit(1);
    },
  );
}
