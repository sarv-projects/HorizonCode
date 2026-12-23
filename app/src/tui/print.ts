/**
 * print.ts: one non-interactive turn (`hzcode -p "prompt"`).
 *
 * HorizonCode `-p --output-format json|stream-json` and `HorizonCode exec --json`
 * are the references. The prompt is sent as ONE turn and the process exits
 * with the canonical code from exitCodeFor (docs/14 §3.2; never restated
 * here). Output formats:
 *
 *   text         the final assistant text and a newline (default)
 *   json         ONE result object at the end
 *   stream-json  one RuntimeEvent per line (NDJSON), then the result object
 *
 * stdout carries ONLY the requested format; notices go to stderr. Approvals
 * stay fail-closed: nothing here prompts, and a guard that needs a human gets
 * a deny (the approval UI is built non-interactive by main.ts).
 */

import type { RunExit, Runtime, RuntimeEvent } from "../contracts";
import { exitCodeFor } from "../core/loop";
import { formatProviderFailureMessage } from "../core/providers/failure-codes";
import { setApprovalPrintMode } from "./approval";
import { errorMessage, sanitizeText } from "./style";

export type PrintFormat = "text" | "json" | "stream-json";

export const PRINT_FORMATS: readonly PrintFormat[] = ["text", "json", "stream-json"];

export interface PrintOptions {
  runtime: Runtime;
  prompt: string;
  format: PrintFormat;
  /** where stdout lines go (default: process.stdout) */
  write?: (chunk: string) => void;
}

/** The final object of `json` and the last line of `stream-json`. */
export interface PrintResult {
  type: "result";
  result: string;
  sessionId: string;
  /** the run outcome plus the process exit code it maps to */
  exit: { terminal: RunExit["terminal"]; detail?: string; code: number };
  /** the harness's last context estimate for the run; null if none was emitted */
  usage: { model: string; contextWindow: number; estimatedInputTokens: number } | null;
  /** distinct top-level tool calls */
  toolCalls: number;
  /** workspace-relative paths named by the turn diffs, in first-changed order */
  changedFiles: string[];
}

/** Paths from a unified diff body (`+++ b/x`, or `--- a/x` when the file was removed). */
export function filesInDiff(diff: string): string[] {
  const out: string[] = [];
  const lines = diff.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!line.startsWith("+++ ")) continue;
    let name = line.slice(4);
    if (name === "/dev/null") {
      const prev = i > 0 ? (lines[i - 1] as string) : "";
      if (!prev.startsWith("--- ")) continue;
      name = prev.slice(4);
    }
    name = name.replace(/^[ab]\//, "");
    if (name !== "" && !out.includes(name)) out.push(name);
  }
  return out;
}

export async function runPrint(opts: PrintOptions): Promise<number> {
  const write = opts.write ?? ((chunk: string) => void process.stdout.write(chunk));
  const calls = new Set<string>();
  const changed: string[] = [];
  let usage: PrintResult["usage"] = null;
  let lastExit: RunExit | undefined;
  let text = "";
  let signal: 129 | 130 | 143 | null = null;

  const abortFor = (name: "SIGHUP" | "SIGINT" | "SIGTERM", code: 129 | 130 | 143): void => {
    if (signal === null) {
      signal = code;
      process.stderr.write(`hzcode: interrupted (${name}) — turn aborted\n`);
    }
    try {
      opts.runtime.abort();
    } catch {
      /* nothing in flight */
    }
  };
  const onSigint = (): void => abortFor("SIGINT", 130);
  const onSigterm = (): void => abortFor("SIGTERM", 143);
  const onSighup = (): void => abortFor("SIGHUP", 129);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);

  const onEvent = (ev: RuntimeEvent): void => {
    if (!ev) return;
    if (ev.type === "tool.card") calls.add(ev.callId);
    else if (ev.type === "turn.diff") {
      for (const f of filesInDiff(ev.diff)) if (!changed.includes(f)) changed.push(f);
    } else if (ev.type === "context.usage") {
      usage = { model: ev.model, contextWindow: ev.window, estimatedInputTokens: ev.estimatedInput };
    } else if (ev.type === "error") {
      process.stderr.write(`hzcode: ${sanitizeText(formatProviderFailureMessage(ev.message, ev.code))}\n`);
    }
    if (opts.format === "stream-json") write(JSON.stringify(ev) + "\n");
  };

  setApprovalPrintMode(true);
  try {
    const res = await opts.runtime.send(opts.prompt, { onEvent });
    text = res.text ?? "";
    lastExit = res.exit;
  } catch (err) {
    // A throw is an internal error, never a success.
    process.stderr.write(`hzcode: request failed: ${errorMessage(err)}\n`);
    lastExit = { terminal: "failed", detail: "internal_error" };
  } finally {
    setApprovalPrintMode(false);
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("SIGHUP", onSighup);
  }

  const code = signal ?? exitCodeFor(lastExit);
  if (opts.format === "text") {
    const outText = Boolean((process.stdout as { isTTY?: boolean } | undefined)?.isTTY) ? sanitizeText(text) : text;
    write(outText.endsWith("\n") || outText === "" ? outText : outText + "\n");
  } else {
    const exit: PrintResult["exit"] = { terminal: lastExit?.terminal ?? "succeeded", code };
    if (lastExit?.detail !== undefined) exit.detail = lastExit.detail;
    const result: PrintResult = {
      type: "result",
      result: text,
      sessionId: opts.runtime.sessionId,
      exit,
      usage,
      toolCalls: calls.size,
      changedFiles: changed,
    };
    write(JSON.stringify(result) + "\n");
  }
  return code;
}
