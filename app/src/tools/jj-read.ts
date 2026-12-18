/**
 * Read-only Jujutsu (`jj`) VCS tools — fixed argv through spawnOwned (no shell string).
 * Mirrors `git-read.ts`: fs.read guard on workspace root, sandboxMode: "read-only",
 * deferred exposure so non-jj repos incur zero prompt-cache overhead.
 */

import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { kernelStateDir, spawnOwned } from "../core/owned-spawn";
import { resolveRealTarget, scrubEnv, truncate } from "./helpers";

const MAX_OUTPUT = 30_000;
const DEFAULT_LOG_LIMIT = 20;
const MAX_LOG_LIMIT = 100;
const JJ_TIMEOUT_MS = 60_000;

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function guardWorkspaceRead(ctx: ToolContext, root: string): Promise<string | null> {
  const action: GuardAction = { kind: "fs.read", target: root };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") {
    return `denied by policy${decision.reason ? `: ${decision.reason}` : ""}`;
  }
  if (decision.decision === "ask") {
    const ok = await ctx.approve({ title: "Jujutsu read", detail: root, kind: "fs.read" }, action);
    if (!ok) return "declined by user";
  }
  return null;
}

async function runJj(ctx: ToolContext, repoRoot: string, argv: string[]): Promise<ToolResult> {
  if (ctx.signal.aborted) return fail("aborted");
  const denied = await guardWorkspaceRead(ctx, repoRoot);
  if (denied !== null) return fail(denied);
  if (ctx.signal.aborted) return fail("aborted");
  const cmd = [
    "jj",
    "--ignore-working-copy",
    "--no-pager",
    "--color=never",
    "--config=ui.pager=never",
    "--config=ui.diff-formatter=:git",
    "-R",
    repoRoot,
    ...argv,
  ];
  let proc: Awaited<ReturnType<typeof spawnOwned>>["proc"];
  try {
    ({ proc } = await spawnOwned(cmd, {
      stateDir: kernelStateDir(ctx.workspace),
      label: `jj:${argv[0] ?? "?"}`,
      cwd: repoRoot,
      env: scrubEnv(),
      stdio: { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      longLived: false,
      sandboxWrap: "auto",
      sandboxMode: "read-only",
      kernel: ctx.kernel,
    }));
  } catch (e) {
    return fail(`jj failed to start: ${msg(e)}`);
  }

  const decoder = new TextDecoder();
  let out = "";
  let err = "";
  const readStream = async (stream: ReadableStream<Uint8Array> | undefined, sink: "out" | "err"): Promise<void> => {
    if (stream === undefined) return;
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const piece = decoder.decode(value, { stream: true });
        if (sink === "out") {
          if (out.length < MAX_OUTPUT) out += piece.slice(0, MAX_OUTPUT - out.length);
        } else if (err.length < 4000) {
          err += piece.slice(0, 4000 - err.length);
        }
      }
    } catch {
      /* closed */
    }
  };

  const pump = Promise.all([readStream(proc.stdout, "out"), readStream(proc.stderr, "err")]);
  let timedOut = false;
  let aborted = false;
  const killProc = (): void => {
    try {
      proc.kill(9);
    } catch {
      /* ignore */
    }
  };
  const onAbort = (): void => {
    aborted = true;
    killProc();
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    killProc();
  }, JJ_TIMEOUT_MS);
  try {
    if (ctx.signal.aborted) {
      aborted = true;
      killProc();
    }
    await Promise.race([proc.exited, pump]).catch(() => {});
    await pump.catch(() => {});
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
  }

  if (aborted) return fail("aborted");
  const code = proc.exitCode ?? (proc.signalCode ? -1 : timedOut ? -1 : 0);
  if (timedOut) return fail("jj timed out");
  if (code !== 0) {
    const detail = err.trim() || out.trim() || `exit ${code}`;
    return { ok: false, output: truncate(out, MAX_OUTPUT), error: detail };
  }
  const body = out.trim() === "" ? "(no output)" : truncate(out, MAX_OUTPUT);
  return { ok: true, output: body };
}

function jjRoot(ctx: ToolContext, args: Record<string, unknown>): string | ToolResult {
  if (typeof args.cwd === "string" && args.cwd.trim() !== "") {
    const target = resolveRealTarget(ctx.cwd, args.cwd.trim(), ctx.workspace);
    if (!target.inside) return fail("cwd must stay inside the workspace");
    return target.real;
  }
  return resolveRealTarget(ctx.cwd, ".", ctx.workspace).real;
}

function optionalRelPath(
  ctx: ToolContext,
  raw: unknown,
  base: string,
): { ok: true; rel: string | undefined } | { ok: false; error: string } {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: true, rel: undefined };
  const target = resolveRealTarget(base, raw.trim(), ctx.workspace);
  if (!target.inside) return { ok: false, error: "path must stay inside the workspace" };
  return { ok: true, rel: raw.trim() };
}

function validateRevset(raw: unknown): string | undefined | { error: string } {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith("-")) return { error: "revision must not start with '-'" };
  if (trimmed.length > 256) return { error: "revision expression too long" };
  return trimmed;
}

const sharedJjParams = {
  type: "object" as const,
  properties: {
    cwd: { type: "string", description: "Repository path relative to workspace (default: workspace root)." },
  },
};

export const jjStatusTool: Tool = {
  name: "jj_status",
  description: "Read-only `jj status` in the workspace (working copy changes and parent commit).",
  parameters: sharedJjParams,
  concurrencyClass: "shared",
  exposure: "deferred",
  searchInfo: { keywords: ["jj", "jujutsu", "vcs", "status", "working copy"] },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const dir = jjRoot(ctx, args);
    if (typeof dir !== "string") return dir;
    return await runJj(ctx, dir, ["status"]);
  },
};

export const jjDiffTool: Tool = {
  name: "jj_diff",
  description: "Read-only `jj diff` in the workspace (git-format unified diff, optional revision and path).",
  parameters: {
    ...sharedJjParams,
    properties: {
      ...sharedJjParams.properties,
      revision: { type: "string", description: "Optional Jujutsu revision or revset (e.g. '@' or '@-')." },
      path: { type: "string", description: "Optional workspace-relative path to restrict the diff." },
      stat: { type: "boolean", description: "Show diffstat summary instead of full patch (default false)." },
    },
  },
  concurrencyClass: "shared",
  exposure: "deferred",
  searchInfo: { keywords: ["jj", "jujutsu", "vcs", "diff", "patch"] },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const dir = jjRoot(ctx, args);
    if (typeof dir !== "string") return dir;
    const rev = validateRevset(args.revision);
    if (typeof rev === "object") return fail(rev.error);
    const rel = optionalRelPath(ctx, args.path, dir);
    if (rel.ok === false) return fail(rel.error);
    const argv = ["diff", args.stat === true ? "--stat" : "--git"];
    if (rev !== undefined) argv.push("-r", rev);
    if (rel.rel !== undefined) argv.push("--", rel.rel);
    return await runJj(ctx, dir, argv);
  },
};

export const jjLogTool: Tool = {
  name: "jj_log",
  description: "Read-only `jj log` in the workspace (bounded revision graph history).",
  parameters: {
    ...sharedJjParams,
    properties: {
      ...sharedJjParams.properties,
      revisions: { type: "string", description: "Optional Jujutsu revset (e.g. 'ancestors(@, 10)')." },
      limit: { type: "number", description: "Max revisions to return (default 20, max 100)." },
    },
  },
  concurrencyClass: "shared",
  exposure: "deferred",
  searchInfo: { keywords: ["jj", "jujutsu", "vcs", "log", "history", "revset"] },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const dir = jjRoot(ctx, args);
    if (typeof dir !== "string") return dir;
    const rev = validateRevset(args.revisions);
    if (typeof rev === "object") return fail(rev.error);
    const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : DEFAULT_LOG_LIMIT;
    const limit = Math.max(1, Math.min(rawLimit, MAX_LOG_LIMIT));
    const argv = ["log", "--limit", String(limit)];
    if (rev !== undefined) argv.push("-r", rev);
    return await runJj(ctx, dir, argv);
  },
};
