/**
 * `shell_bg` — poll, read output from, or kill a shell command the `shell` tool
 * auto-backgrounded (C-7). Uses the capture registry in shell-auto-background.ts.
 */

import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import {
  backgroundCapture,
  backgroundCapturesForSession,
  tailBackgroundOutput,
} from "../core/shell-auto-background";
import { truncate } from "./helpers";

const KILL_GRACE_MS = 2000;
const MAX_OUTPUT = 30_000;
const DEFAULT_TAIL_LINES = 80;

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * D-3: a pid is addressable only through a capture row owned by the CALLING
 * session. Without this, an arbitrary host pid could be killed (or probed)
 * behind one shell.exec approval, and a foreign session's command line leaked.
 */
function ownedCapture(
  pid: number,
  ctx: ToolContext,
): { row: ReturnType<typeof backgroundCapture> } | { error: string } {
  const row = backgroundCapture(pid);
  if (row === undefined) {
    return { error: `pid ${pid} is not an auto-backgrounded job of this session` };
  }
  if (row.sessionId !== ctx.sessionId) {
    return { error: `pid ${pid} belongs to another session` };
  }
  return { row };
}

function resolvePid(args: Record<string, unknown>): number | undefined {
  const raw = args.pid;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return undefined;
}

async function killBackground(pid: number, ctx: ToolContext): Promise<ToolResult> {
  // Ownership first: never prompt, never signal, for a pid this session does not own.
  const owned = ownedCapture(pid, ctx);
  if ("error" in owned) return fail(owned.error);
  const action: GuardAction = { kind: "shell.exec", target: `shell_bg: kill background pid ${pid}` };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") {
    return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
  }
  if (decision.decision === "ask") {
    const approved = await ctx.approve({ title: "Kill background shell", detail: `pid ${pid}`, kind: "shell.exec" }, action);
    if (!approved) return fail("declined by user");
  }
  const row = owned.row;
  const signal = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        /* already gone */
      }
    }
  };
  signal("SIGTERM");
  await sleep(KILL_GRACE_MS);
  if (pidAlive(pid)) {
    signal("SIGKILL");
    await sleep(100);
  }
  const alive = pidAlive(pid);
  const cap = row ?? backgroundCapture(pid);
  const exitHint =
    cap?.exitCode !== undefined && cap.exitCode !== null
      ? `exit ${cap.exitCode}`
      : cap?.signalCode
        ? `signal ${cap.signalCode}`
        : alive
          ? "still running"
          : "exited";
  return {
    ok: !alive,
    output: `Sent SIGTERM/SIGKILL to background pid ${pid} (${exitHint})`,
    ...(alive ? { error: "process still alive" } : {}),
  };
}

function pollJob(pid: number, ctx: ToolContext): ToolResult {
  const owned = ownedCapture(pid, ctx);
  if ("error" in owned) return fail(owned.error);
  const row = owned.row;
  const running = row.exitCode === undefined ? pidAlive(pid) : false;
  const state = running ? "running" : "exited";
  const exit =
    row.exitCode !== undefined && row.exitCode !== null
      ? `exit_code=${row.exitCode}`
      : row.signalCode
        ? `signal=${row.signalCode}`
        : running
          ? "exit_code=unknown"
          : "exit_code=unknown";
  const elapsed = Math.max(0, Math.round((Date.now() - row.startedAtMs) / 1000));
  return {
    ok: true,
    output: [
      `pid ${pid}: ${state} (${exit})`,
      `session=${row.sessionId}`,
      `elapsed=${elapsed}s`,
      `command=${row.command}`,
      `cwd=${row.cwd}`,
      row.logPath ? `log=${row.logPath}` : "",
    ]
      .filter((l) => l !== "")
      .join("\n"),
  };
}

function outputJob(pid: number, lines: number, ctx: ToolContext): ToolResult {
  const owned = ownedCapture(pid, ctx);
  if ("error" in owned) return fail(owned.error);
  const row = owned.row;
  const tail = tailBackgroundOutput(pid, lines);
  const header = row ? `pid ${pid} (${row.command})\n---\n` : `pid ${pid}\n---\n`;
  return { ok: true, output: truncate(header + tail, MAX_OUTPUT) };
}

function listJobs(sessionId: string): ToolResult {
  const rows = backgroundCapturesForSession(sessionId);
  if (rows.length === 0) {
    // D-3: never enumerate another session's jobs (command lines are its data).
    return { ok: true, output: "No auto-backgrounded shell jobs in this session." };
  }
  const lines = rows.map((r) => {
    const live = r.exitCode === undefined && pidAlive(r.pid);
    return `- pid ${r.pid} ${live ? "running" : "exited"} — ${r.command}`;
  });
  return { ok: true, output: lines.join("\n") };
}

export const shellBgTool: Tool = {
  name: "shell_bg",
  description:
    "Poll, read output from, or kill a long-running command the shell tool auto-backgrounded. " +
    "Use poll for running/exited status, output for the latest captured lines, kill to SIGTERM then SIGKILL.",
  parameters: {
    type: "object",
    properties: {
      op: {
        type: "string",
        enum: ["poll", "output", "kill", "list"],
        description: "Operation: poll status, tail output, kill the process, or list known jobs.",
      },
      pid: { type: "number", description: "Process id from the shell auto-background notice (required except for list)." },
      lines: {
        type: "number",
        description: `Lines of output to return for op=output (default ${DEFAULT_TAIL_LINES}, max 500).`,
      },
    },
    required: ["op"],
  },

  concurrencyClass: "exclusive",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      const op = typeof args.op === "string" ? args.op.trim() : "";
      if (op === "list") return listJobs(ctx.sessionId);
      const pid = resolvePid(args);
      if (pid === undefined) return fail("pid is required");
      if (op === "poll") return pollJob(pid, ctx);
      if (op === "output") {
        const lines =
          typeof args.lines === "number" && Number.isFinite(args.lines)
            ? Math.min(500, Math.max(1, Math.floor(args.lines)))
            : DEFAULT_TAIL_LINES;
        return outputJob(pid, lines, ctx);
      }
      if (op === "kill") return await killBackground(pid, ctx);
      return fail(`unknown op: ${op || "(missing)"}`);
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};