/**
 * `preview` — start, stop, or check a local preview server for the project.
 *
 * A preview is a long-running dev process: `start` resolves a command (explicit,
 * else the package.json `dev`/`start` script), confines the working directory to
 * the workspace, asks the guard like any shell command would, spawns it detached
 * with output captured to a ring buffer, and scans that output for the URL to
 * show the human. The registry is process-global — any session's `status` sees
 * every preview and any session's `stop` can kill one by id — and the runtime's
 * `close()` stops everything that is still live.
 */

import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { newId } from "../contracts";
import type { KernelClient } from "../core/kernel";
import { kernelStateDir, spawnOwned, type OwnedProc } from "../core/owned-spawn";
import { realpathish } from "../core/paths";
import { shellCompoundRefusal } from "../core/shell-split";
import { invisibleUnicodeError, scrubEnv } from "./helpers";

const OUTPUT_CAP = 4096;
const URL_WAIT_MS = 12_000;
const MAX_ACTIVE_PREVIEWS = 8;
/** How much of a package.json script body an approval names. */
const SCRIPT_HEAD_CHARS = 200;

interface PreviewEntry {
  id: string;
  pid: number;
  cmd: string;
  cwd: string;
  sessionId: string;
  url?: string;
  startedAt: number;
  proc: OwnedProc;
  output: string; // ring buffer, OUTPUT_CAP bytes
  /** Set when started via kernel preview.start OwnerLog (1106 and 1107). */
  kernelOwned?: boolean;
  /** Workspace root for kernel preview.stop when kernelOwned. */
  workspace?: string;
  /** Trusted kernel used for OwnerLog preview.stop (**1107**). */
  kernelClient?: KernelClient;
}

/**
 * The process-global preview registry: one entry per started preview, whatever
 * session started it. `status` lists everything, `stop` takes any id, and the
 * runtime's close() drains it (stopAllPreviews).
 */
const PREVIEWS = new Map<string, PreviewEntry>();

/**
 * Ruling **1106**: register a kernel-OwnerLog-started preview so `status`/`stop`
 * see it. Output is drained from the kernel log file (not ambient spawnOwned pipes).
 */
export function registerKernelPreview(args: {
  id: string;
  pid: number;
  cmd: string;
  cwd: string;
  sessionId: string;
  logPath: string;
  workspace?: string;
  kernel?: KernelClient;
}): void {
  const proc = {
    pid: args.pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout: undefined,
    stderr: undefined,
    kill(sig?: NodeJS.Signals): void {
      try {
        process.kill(-args.pid, sig ?? "SIGTERM");
      } catch {
        try {
          process.kill(args.pid, sig ?? "SIGTERM");
        } catch {
          /* already gone */
        }
      }
    },
  } as unknown as OwnedProc;
  const entry: PreviewEntry = {
    id: args.id,
    pid: args.pid,
    cmd: args.cmd,
    cwd: args.cwd,
    sessionId: args.sessionId,
    startedAt: Date.now(),
    proc,
    output: "",
    kernelOwned: true,
    workspace: args.workspace ?? args.cwd,
    ...(args.kernel !== undefined ? { kernelClient: args.kernel } : {}),
  };
  PREVIEWS.set(entry.id, entry);
  // Best-effort: hydrate ring buffer from kernel log for URL/status.
  try {
    const text = readFileSync(args.logPath, "utf8");
    if (text !== "") appendOutput(entry, text);
    const url = scanUrl(entry.output, undefined);
    if (url !== undefined) entry.url = url;
  } catch {
    /* log may still be empty */
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function appendOutput(entry: PreviewEntry, chunk: string): void {
  entry.output = (entry.output + chunk).slice(-OUTPUT_CAP);
}

function tail(entry: PreviewEntry): string {
  const text = entry.output.trim();
  return text === "" ? "(no output yet)" : text.slice(-2000);
}

/** Drain one child stream into the entry's ring buffer until it closes. */
async function pumpToOutput(stream: ReadableStream<Uint8Array> | undefined, entry: PreviewEntry): Promise<void> {
  if (stream === undefined) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) appendOutput(entry, decoder.decode(value, { stream: true }));
    }
  } catch {
    /* stream closed by a kill */
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * SIGTERM then SIGKILL to the whole process group (child was spawned detached).
 * Ruling **1107**: kernel-owned previews prefer `preview.stop` OwnerLog when a
 * trusted kernel + EXTENDED are available; Bun kill remains the fallback.
 */
async function killEntry(entry: PreviewEntry, ctx?: ToolContext): Promise<void> {
  if (
    entry.kernelOwned === true &&
    entry.kernelClient !== undefined &&
    (process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() === "1"
  ) {
    try {
      const { tryKernelPreviewStopRoute } = await import("../core/effect-kernel-mutation-route");
      const workspace = entry.workspace ?? ctx?.workspace ?? entry.cwd;
      const stopped = await tryKernelPreviewStopRoute(
        entry.kernelClient,
        workspace,
        `preview-stop-${entry.id}-${Date.now().toString(36)}`,
        entry.id,
        { sessionId: ctx?.sessionId ?? entry.sessionId, admittedByLoop: true },
      );
      if (stopped?.result.ok === true) {
        if (alive(entry.pid)) {
          // Kernel reported stop; still ensure the pid is gone.
          try {
            process.kill(-entry.pid, "SIGKILL");
          } catch {
            try {
              process.kill(entry.pid, "SIGKILL");
            } catch {
              /* gone */
            }
          }
        }
        return;
      }
    } catch {
      /* fall through to Bun kill */
    }
  }
  const signal = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-entry.pid, sig);
    } catch {
      try {
        entry.proc.kill(sig);
      } catch {
        /* already gone */
      }
    }
  };
  signal("SIGTERM");
  await sleep(400);
  if (alive(entry.pid)) {
    signal("SIGKILL");
    await sleep(100);
  }
}

function scanUrl(text: string, port: number | undefined): string | undefined {
  const urls = (text.match(/https?:\/\/[^\s"'\x1b<>)\]]+/g) ?? []).map((url) => url.replace(/[.,;:]+$/, ""));
  if (urls.length === 0) return undefined;
  if (port !== undefined) {
    const withPort = urls.find((url) => url.includes(`:${port}`));
    if (withPort) return withPort;
  }
  return urls.find((url) => /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(url)) ?? urls[0];
}

/**
 * True when `target` resolves inside the workspace root. This mirrors
 * core/loop.ts `pathInsideWorkspace` (same `realpathish` resolution, so a
 * symlink out of the workspace is classified by where it lands); it lives here
 * because a tool importing core/loop would close the cycle tools → loop → tools.
 */
function insideWorkspace(workspace: string, target: string): boolean {
  const root = realpathish(workspace);
  const resolved = realpathish(target);
  if (resolved === root) return true;
  const rel = path.relative(root, resolved);
  return rel !== "" && !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

/**
 * The preview working directory, confined to the workspace: a cwd resolving
 * outside it (through `..` or a symlink) is refused with a typed error naming
 * both paths, before any command resolution or guard interaction.
 */
function resolveCwd(ctx: ToolContext, args: Record<string, unknown>): { cwd: string } | { error: string } {
  const value = typeof args.cwd === "string" ? args.cwd.trim() : "";
  const resolved = value === "" ? ctx.cwd : path.resolve(ctx.cwd, value);
  if (!insideWorkspace(ctx.workspace, resolved)) {
    return {
      error: `HZ_PRECONDITION_FAILED: preview cwd is outside the workspace: ${resolved} is not inside ${ctx.workspace}`,
    };
  }
  return { cwd: resolved };
}

interface ResolvedCommand {
  command: string;
  /** The package.json script name, when the command was auto-detected. */
  script?: string;
  /** The script's shell body, so the approval shows what will actually run. */
  scriptBody?: string;
}

/** One flat line, truncated to a sane head for an approval. */
function head(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}\u2026` : flat;
}

/** Explicit command, else package.json `dev`, else `start`, else undefined. */
function resolveCommand(cwd: string, args: Record<string, unknown>): ResolvedCommand | undefined {
  const explicit = typeof args.command === "string" ? args.command.trim() : "";
  if (explicit !== "") return { command: explicit };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8"));
    const scripts =
      parsed !== null && typeof parsed === "object" && (parsed as { scripts?: unknown }).scripts !== null
        ? ((parsed as { scripts?: Record<string, unknown> }).scripts ?? {})
        : {};
    const hasBun = typeof Bun !== "undefined" && typeof Bun.which === "function" && Bun.which("bun") !== null;
    const runner = hasBun ? "bun" : "npm";
    if (typeof scripts.dev === "string") return { command: `${runner} run dev`, script: "dev", scriptBody: scripts.dev };
    if (typeof scripts.start === "string") return { command: `${runner} run start`, script: "start", scriptBody: scripts.start };
  } catch {
    /* no package.json or unreadable: only an explicit command can work */
  }
  return undefined;
}

async function startPreview(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const resolvedCwd = resolveCwd(ctx, args);
  if ("error" in resolvedCwd) return { ok: false, output: resolvedCwd.error, error: resolvedCwd.error };
  const cwd = resolvedCwd.cwd;
  const resolvedCommand = resolveCommand(cwd, args);
  if (resolvedCommand === undefined) {
    return {
      ok: false,
      output: "No command to start: pass `command`, or add a `dev` or `start` script to package.json.",
      error: "no preview command",
    };
  }
  const command = resolvedCommand.command;
  const invisible = invisibleUnicodeError(command, "preview command");
  if (invisible) {
    return { ok: false, output: invisible, error: invisible };
  }
  if (resolvedCommand.scriptBody !== undefined) {
    const invisibleScript = invisibleUnicodeError(resolvedCommand.scriptBody, "preview package.json script");
    if (invisibleScript) {
      return { ok: false, output: invisibleScript, error: invisibleScript };
    }
  }
  const compound = shellCompoundRefusal(command);
  if (compound) {
    return { ok: false, output: compound, error: compound };
  }
  const portNumber = typeof args.port === "number" && Number.isFinite(args.port) ? Math.floor(args.port) : undefined;

  // The same guard path a shell command would take.
  const action: GuardAction = { kind: "shell.exec", target: command };
  let decision: { decision: string; reason?: string };
  try {
    decision = await ctx.guard(action);
  } catch (err) {
    tunnelPermissionError(err);
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `DENIED by policy: guard unavailable (${message})`, error: "guard unavailable" };
  }
  if (decision.decision === "deny") {
    const reason = decision.reason ?? "shell.exec";
    return { ok: false, output: `DENIED by policy: ${reason}`, error: `DENIED by policy: ${reason}` };
  }
  if (decision.decision === "ask") {
    // Show what will actually run and where: the resolved cwd, the resolved
    // command, and — for an auto-detected script — the script body itself.
    const detail = [`cwd: ${cwd}`, `command: ${command}`];
    if (resolvedCommand.script !== undefined && resolvedCommand.scriptBody !== undefined) {
      detail.push(`package.json script "${resolvedCommand.script}": ${head(resolvedCommand.scriptBody, SCRIPT_HEAD_CHARS)}`);
    }
    let approved = false;
    try {
      approved = await ctx.approve({ title: `start preview: ${command}`, detail: detail.join("\n"), kind: "shell.exec" }, action);
    } catch (err) {
      tunnelPermissionError(err);
      approved = false;
    }
    if (!approved) return { ok: false, output: "DECLINED by the user", error: "DECLINED by the user" };
  }

  // Re-verify workspace containment after approval (TOCTOU symlink defense).
  if (!insideWorkspace(ctx.workspace, cwd)) {
    const error = `HZ_PRECONDITION_FAILED: preview cwd escaped the workspace after approval: ${cwd} is not inside ${ctx.workspace}`;
    return { ok: false, output: error, error };
  }

  // Prune exited previews before checking active preview cap.
  for (const [id, existing] of PREVIEWS) {
    if (!alive(existing.pid)) PREVIEWS.delete(id);
  }
  if (PREVIEWS.size >= MAX_ACTIVE_PREVIEWS) {
    const error = `preview limit reached (${MAX_ACTIVE_PREVIEWS} active previews); stop one before starting another`;
    return { ok: false, output: error, error };
  }
  if (ctx.signal.aborted) {
    return { ok: false, output: "aborted", error: "aborted" };
  }

  // Ruling 1147/1149/1155: tool-path preview.start OwnerLog under EXTENDED + KernelClient;
  // EffectHost-on never falls through to ambient Bun spawn.
  const kernelCandidate = ctx.kernel as unknown;
  const kernelClient =
    kernelCandidate !== null &&
    typeof kernelCandidate === "object" &&
    typeof (kernelCandidate as KernelClient).executeEffect === "function" &&
    typeof (kernelCandidate as KernelClient).makeLease === "function"
      ? (kernelCandidate as KernelClient)
      : undefined;
  const extended = (process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() === "1";
  let previewMissDetail: string | undefined;
  if (kernelClient !== undefined && extended) {
    try {
      const { tryKernelPreviewStartRoute } = await import("../core/effect-kernel-mutation-route");
      const started = await tryKernelPreviewStartRoute(
        kernelClient,
        ctx.workspace,
        `preview-start-${Date.now().toString(36)}`,
        { command, cwd },
        { sessionId: ctx.sessionId, admittedByLoop: true },
      );
      if (started?.result.ok === true) {
        registerKernelPreview({
          id: started.previewId,
          pid: started.pid,
          cmd: started.command,
          cwd,
          sessionId: ctx.sessionId,
          logPath: started.logPath,
          workspace: ctx.workspace,
          kernel: kernelClient,
        });
        const entry = PREVIEWS.get(started.previewId);
        if (entry === undefined) {
          return { ok: true, output: started.result.output };
        }
        const deadline = Date.now() + URL_WAIT_MS;
        for (;;) {
          if (ctx.signal.aborted) {
            await killEntry(entry, ctx);
            PREVIEWS.delete(entry.id);
            return { ok: false, output: "aborted", error: "aborted" };
          }
          try {
            const text = readFileSync(started.logPath, "utf8");
            if (text !== "") appendOutput(entry, text);
          } catch {
            /* log may still be empty */
          }
          const url = scanUrl(entry.output, portNumber);
          if (url !== undefined) {
            entry.url = url;
            return {
              ok: true,
              output: `Preview running at ${url} (pid ${started.pid}, id ${entry.id})\ncommand: ${command}`,
            };
          }
          if (!alive(entry.pid)) {
            PREVIEWS.delete(entry.id);
            return {
              ok: false,
              output: `Preview command exited before announcing a URL\n--- output ---\n${tail(entry)}`,
              error: "preview exited",
            };
          }
          if (Date.now() >= deadline) {
            return {
              ok: true,
              output:
                `Preview started but no URL detected within ${URL_WAIT_MS / 1000}s (pid ${started.pid}, id ${entry.id})\n` +
                `warning: the server may still be starting — check again with status\ncommand: ${command}\n--- output ---\n${tail(entry)}`,
            };
          }
          await sleep(250, ctx.signal);
        }
      }
      previewMissDetail =
        started?.result.error ??
        started?.result.output ??
        "kernel preview.start refused";
    } catch {
      previewMissDetail = "kernel preview.start refused";
    }
  }
  {
    const { effectHostKernelMode } = await import("../core/effect-kernel-mutation-route");
    if (effectHostKernelMode(process.env) !== "off") {
      const error =
        previewMissDetail ??
        (kernelClient === undefined
          ? "preview.start requires KernelClient under EffectHost (no ambient Bun fallback)"
          : !extended
            ? "preview.start requires HZ_EFFECT_HOST_KERNEL_EXTENDED=1 under EffectHost (no ambient Bun fallback)"
            : "kernel preview.start refused (no ambient Bun fallback under EffectHost)");
      return { ok: false, output: error, error };
    }
  }

  let proc: OwnedProc;
  try {
    // NF-071: the single spawn path. A preview is long-lived, so the owner-death
    // supervisor starts with it — a SIGKILL of hzcode can no longer leave a dev
    // server (or its children) behind; `detached` is what the supervisor's
    // killpg needs, and it is also what stop relies on to kill the whole tree.
    ({ proc } = await spawnOwned(["bash", "-lc", command], {
      stateDir: kernelStateDir(ctx.workspace),
      label: `preview: ${command}`,
      cwd,
      // Every process-spawning tool scrubs the environment (helpers rule): a dev
      // server must never inherit provider keys or other secrets from hzcode.
      env: scrubEnv(),
      stdio: { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      detached: true, // its own process group, so stop can kill the whole tree
      sandboxWrap: "auto",
      sandboxMode: ctx.sandboxMode ?? "workspace-write",
      kernel: ctx.kernel,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `could not start the preview: ${message}`, error: message };
  }

  const pid = proc.pid;

  const entry: PreviewEntry = {
    id: newId().slice(0, 8),
    pid,
    cmd: command,
    cwd,
    sessionId: ctx.sessionId,
    startedAt: Date.now(),
    proc,
    output: "",
  };
  PREVIEWS.set(entry.id, entry);

  // Keep draining the pipes for the life of the entry: a full pipe would
  // otherwise stall the server. This also feeds the ring buffer and URL scan.
  void pumpToOutput(proc.stdout, entry);
  void pumpToOutput(proc.stderr, entry);

  const deadline = Date.now() + URL_WAIT_MS;
  for (;;) {
    if (ctx.signal.aborted) {
      await killEntry(entry);
      PREVIEWS.delete(entry.id);
      return { ok: false, output: "aborted", error: "aborted" };
    }
    const url = scanUrl(entry.output, portNumber);
    if (url !== undefined) {
      entry.url = url;
      return { ok: true, output: `Preview running at ${url} (pid ${pid}, id ${entry.id})\ncommand: ${command}` };
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      await killEntry(entry);
      PREVIEWS.delete(entry.id);
      return {
        ok: false,
        output: `Preview command exited (code ${proc.exitCode ?? "signal"}) before announcing a URL\n--- output ---\n${tail(entry)}`,
        error: `preview exited (${proc.exitCode ?? "signal"})`,
      };
    }
    if (Date.now() >= deadline) {
      return {
        ok: true,
        output:
          `Preview started but no URL detected within ${URL_WAIT_MS / 1000}s (pid ${pid}, id ${entry.id})\n` +
          `warning: the server may still be starting — check again with status\ncommand: ${command}\n--- output ---\n${tail(entry)}`,
      };
    }
    await sleep(250, ctx.signal);
  }
}

/**
 * Stop every preview this process knows about (the runtime's close() hook).
 * Returns how many were stopped; a preview already gone still comes out of the
 * registry.
 */
export async function stopAllPreviews(ctx?: ToolContext): Promise<number> {
  const entries = [...PREVIEWS.values()];
  for (const entry of entries) {
    await killEntry(entry, ctx);
    PREVIEWS.delete(entry.id);
  }
  return entries.length;
}

async function guardStopPreview(ctx: ToolContext, target: string): Promise<ToolResult | undefined> {
  const action: GuardAction = { kind: "shell.exec", target };
  let decision: { decision: string; reason?: string };
  try {
    decision = await ctx.guard(action);
  } catch (err) {
    tunnelPermissionError(err);
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `DENIED by policy: guard unavailable (${message})`, error: "guard unavailable" };
  }
  if (decision.decision === "deny") {
    const reason = decision.reason ?? "shell.exec";
    return { ok: false, output: `DENIED by policy: ${reason}`, error: `DENIED by policy: ${reason}` };
  }
  if (decision.decision === "ask") {
    let approved = false;
    try {
      approved = await ctx.approve({ title: `stop preview: ${target}`, detail: target, kind: "shell.exec" }, action);
    } catch (err) {
      tunnelPermissionError(err);
      approved = false;
    }
    if (!approved) return { ok: false, output: "DECLINED by the user", error: "DECLINED by the user" };
  }
  return undefined;
}

async function stopPreviews(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (id !== "") {
    const entry = PREVIEWS.get(id);
    if (!entry || entry.sessionId !== ctx.sessionId) {
      return { ok: true, output: `No preview with id ${id}.` };
    }
    const denied = await guardStopPreview(ctx, `preview: stop ${entry.id} (pid ${entry.pid})`);
    if (denied !== undefined) return denied;
    await killEntry(entry, ctx);
    PREVIEWS.delete(entry.id);
    return { ok: true, output: `Stopped preview ${entry.id} (pid ${entry.pid}) — ${entry.cmd}` };
  }
  const entries = [...PREVIEWS.values()].filter((entry) => entry.sessionId === ctx.sessionId);
  if (entries.length === 0) return { ok: true, output: "No previews to stop." };
  const denied = await guardStopPreview(
    ctx,
    `preview: stop ${entries.map((e) => `${e.id}(pid ${e.pid})`).join(", ")}`,
  );
  if (denied !== undefined) return denied;
  const lines: string[] = [];
  for (const entry of entries) {
    await killEntry(entry, ctx);
    PREVIEWS.delete(entry.id);
    lines.push(`Stopped preview ${entry.id} (pid ${entry.pid}) — ${entry.cmd}`);
  }
  return { ok: true, output: lines.join("\n") };
}

function statusPreviews(ctx: ToolContext): ToolResult {
  const entries = [...PREVIEWS.values()].filter((entry) => entry.sessionId === ctx.sessionId);
  if (entries.length === 0) return { ok: true, output: "No previews." };
  const lines = entries.map((entry) => {
    const up = Math.max(0, Math.round((Date.now() - entry.startedAt) / 1000));
    const state = alive(entry.pid) ? "running" : "exited";
    return `- ${entry.id} pid ${entry.pid} ${state} ${entry.url ?? "(no url yet)"} up ${up}s — ${entry.cmd}`;
  });
  return { ok: true, output: lines.join("\n") };
}

export const previewTool: Tool = {
  name: "preview",
  description:
    "Start, stop, or check a local preview server for the project (dev server, static server, or an explicit command).",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["start", "stop", "status"], description: "Preview operation." },
      command: { type: "string", description: "Explicit command to run (defaults to the package.json dev or start script)." },
      cwd: { type: "string", description: "Working directory for the server, inside the workspace (defaults to the workspace)." },
      id: { type: "string", description: "Preview id to stop (from `status`; scoped to the current session)." },
      port: { type: "number", description: "Expected port, used to spot the URL in the server output." },
    },
    required: ["action"],
  },

  // NF-072: a lifecycle tool — an exclusive call is its own barrier in a batch.
  concurrencyClass: "exclusive",

  // Research §1.6: preview is a niche dev-server tool, a natural Deferred
  // candidate. It is absent from the default spec list and discovered on demand
  // via the `tool_search` meta-tool, matched over the keywords below.
  exposure: "deferred",
  searchInfo: { keywords: ["preview", "dev server", "serve", "localhost", "http", "port"] },

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      const action = args.action;
      if (action !== "start" && action !== "stop" && action !== "status") {
        return { ok: false, output: "", error: `unknown action: ${String(action)} (expected start, stop or status)` };
      }
      if (action === "start") return await startPreview(args, ctx);
      if (action === "stop") return await stopPreviews(args, ctx);
      return statusPreviews(ctx);
    } catch (err) {
      tunnelPermissionError(err);
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `preview failed: ${message}`, error: message };
    }
  },
};
