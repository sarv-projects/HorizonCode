/**
 * output-budget.ts — NF-074 context-cost contracts (v0.1 slice).
 *
 * Three contracts live here, all with one source of constants:
 *  - (a) usage-anchored output fit: the request's maxTokens is fitted to what
 *    is left of the model's window, estimated from the provider's newest
 *    usage anchor plus a locally counted tail, with a fixed framing charge
 *    and an absolute headway margin.
 *  - (b) the R-tools-42 model-facing cap (≤ 16 KiB and ≤ 4,000 tokens per
 *    tool result) with an explicit truncation marker. Over-cap output spills
 *    to `<workspace>/.hz/state/spills/<sha256>.txt` (canonical) or
 *    `<workspace>/.hzcode/spills/<sha256>.txt` (legacy, in place) — the reduced
 *    v0.1 stand-in for the `hz://artifact/...` pointer (no artifact store exists
 *    yet); the caller resolves the directory (paths.ts). When `spillDir` /
 *    `blobCasWorkspace` is set, `planToolOutputCap` offers a spill payload;
 *    the loop admits `fs.write` then persists (ruling 584). `writeSpillFile`
 *    remains the owner-only helper (0700/0600; docs/03 D12).
 *  - Truncation is lossless-resumable in shape: `nextOffset` names the byte
 *    offset of the kept prefix, so the following slice can start there.
 *
 * The token numbers are LOCAL ESTIMATES (bytes / 4) — honest for fitting,
 * never used as accounting. Real usage comes from provider reports.
 */

import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { KernelClient } from "./kernel-client";
import { blobBodyPath, displayBlobBodyPath } from "./blobs";
import { withEffectR170BunMutationFenceSyncForStateFile } from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { blobsDir } from "./paths";
import { artifactUriForHash } from "./artifact-uri";
import { sha256Hex } from "./canon";
import type { ChatMsg } from "../contracts";
import { textFromChatContent } from "./chat-content";
import { admitPredsOutWrite } from "./preds-writer";
import { sweepSpillDirectory } from "./spill-retention";
export {
  DEFAULT_SPILL_RETENTION_MS,
  formatByteSize,
  sliceHeadAndTailUtf8,
  splitUtf8Character,
  sweepSpillDirectory,
  type HeadTailSlice,
  type SweepSpillResult,
} from "./spill-retention";
export {
  StreamingOutputBuffer,
  capLineWidth,
  formatBoundedOutput,
  MAX_OUTPUT_COLUMNS,
  type BoundedOutputResult,
} from "../tools/streaming-output";

export const BYTES_PER_TOKEN_ESTIMATE = 4;
/** Per-message framing charge (NF-074(a): 16 tokens, a constant, not a guess). */
export const FRAMING_CHARGE_TOKENS = 16;
/** R-tools-42 model-facing caps. */
export const MAX_RESULT_BYTES = 16 * 1024;
export const MAX_RESULT_TOKENS = 4_000;
/** R-tools-42: the full untruncated stream cap; above this the call fails. */
export const MAX_TOOL_STREAM_BYTES = 64 * 1024 * 1024;
/** NF-074(a): absolute headway margin kept between input and the window edge. */
export const HEADWAY_TOKENS = 4_096;
export const MIN_OUTPUT_TOKENS = 256;
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
export const DEFAULT_WINDOW_TOKENS = 128 * 1024;

/** Local token estimate: UTF-8 bytes / 4. Fitting only, never accounting. */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(typeof text === "string" ? text : "", "utf8") / BYTES_PER_TOKEN_ESTIMATE);
}

/** Windows for the models we ship; unknown models take the conservative default. */
export function windowForModel(model: string): number {
  const m = (typeof model === "string" ? model : "").toLowerCase();
  if (m.includes("gemini-2.5") || m.includes("gemini-2.0") || m.includes("gemini-1.5")) {
    return 1_000_000;
  }
  if (m.includes("claude") || m.includes("minimax") || m.includes("o1") || m.includes("o3")) return 200 * 1024;
  if (
    m.includes("gpt-4o") ||
    m.includes("gpt-4-turbo") ||
    m.includes("gpt-4.1") ||
    m.includes("deepseek") ||
    m.includes("nemotron")
  ) {
    return 128 * 1024;
  }
  return DEFAULT_WINDOW_TOKENS;
}

/** Whole-prompt local estimate, including framing charges and tool schemas. */
export function estimatePromptTokens(system: string, messages: ChatMsg[], toolsJson = ""): number {
  let total = estimateTokens(system);
  if (toolsJson !== "") total += estimateTokens(toolsJson);
  for (const message of Array.isArray(messages) ? messages : []) {
    total += FRAMING_CHARGE_TOKENS + estimateTokens(textFromChatContent(message.content));
    for (const call of message.toolCalls ?? []) total += estimateTokens(call.arguments ?? "");
  }
  return total;
}

/**
 * NF-074(a): fit the output cap to the remaining window. `inputEstimate` is
 * the anchor (the previous turn's reported input + output tokens) plus the
 * tail counted locally since — or the whole-prompt estimate when no provider
 * usage has been seen yet. Never returns more than the default output cap and
 * never less than the floor; the headway margin is absolute.
 */
export function fitMaxOutputTokens(inputEstimate: number, windowTokens: number = DEFAULT_WINDOW_TOKENS): number {
  const used = Number.isFinite(inputEstimate) ? Math.max(0, Math.floor(inputEstimate)) : 0;
  const window = Number.isFinite(windowTokens) ? Math.floor(windowTokens) : DEFAULT_WINDOW_TOKENS;
  const room = window - used - HEADWAY_TOKENS;
  if (room < MIN_OUTPUT_TOKENS) return MIN_OUTPUT_TOKENS;
  return Math.min(DEFAULT_MAX_OUTPUT_TOKENS, room);
}

export interface ToolOutputCapOptions {
  maxBytes?: number;
  maxTokens?: number;
  /** Absolute directory that receives spilled full outputs; absent = no spill. */
  spillDir?: string;
  /** Path text shown in the marker (e.g. `.hz/state/spills`). Defaults to spillDir. */
  displaySpillDir?: string;
  /**
   * When set, over-cap output is stored in the blob CAS under this workspace
   * (docs/12 §4.1) instead of `spills/<hash>.txt`. Shipped when `HZ_BLOB_SPILL=1`.
   */
  blobCasWorkspace?: string;
  /** Overridable only for tests; production uses the R-tools-42 constant. */
  maxStreamBytes?: number;
}

export interface ToolOutputTruncation {
  reason: "bytes" | "tokens";
  omittedBytes: number;
  omittedLines: number;
  /** Byte offset of the end of the kept prefix: where the next slice starts. */
  nextOffset: number;
  /** Raw spill path (still emitted, still readable). */
  spillPath?: string;
  /** Stable content-sha pointer `hz://artifact/<sha256>` (B-7). */
  artifactUri?: string;
}

export interface ToolOutputPlan {
  text: string;
  truncated?: ToolOutputTruncation;
  spill?: { file: string; contents: string };
}

const isUnix = process.platform !== "win32";

/**
 * Post-create chmod so the mode is exact regardless of umask. Best-effort: a
 * target that vanished between the write and the chmod is not an error, and on
 * non-Unix the call is a no-op (POSIX modes do not exist there).
 */
function setOwnerOnly(target: string, mode: number): void {
  if (!isUnix) return;
  try {
    chmodSync(target, mode);
  } catch {
    /* best effort */
  }
}

/**
 * 7-day retention sweep of the ambient spill dir, at most once per 6h per dir.
 * Ambient (Bun) deletes only: the kernel-routed writer must not call this.
 */
const SPILL_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const sweptSpillDirs = new Map<string, number>();

function maybeSweepSpillDir(dir: string): void {
  const now = Date.now();
  const last = sweptSpillDirs.get(dir);
  if (last !== undefined && now - last < SPILL_SWEEP_INTERVAL_MS) return;
  sweptSpillDirs.set(dir, now);
  sweepSpillDirectory(dir, { nowMs: now });
}

/**
 * Materialise one planned spill, owner-only (docs/03 D12): the directory is
 * chmod 0700 and the file 0600 after the create, umask-proof, and an existing
 * loose-mode file is tightened. Never throws — spilling is best-effort by
 * contract, and a caller that cannot spill still serves the capped text. The
 * write is create-exclusive (`wx`): an existing spill under the same sha256
 * name already holds exactly these bytes.
 */
export function writeSpillFile(spill: { file: string; contents: string }): void {
  // Ruling 1168: under EffectHost-on skip ambient Bun spill (best-effort; never throws; OwnerLog route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    return;
  }
  // P0-3/1041: Bun R170 fence when spill lands under workspace state (EffectHost off only).
  withEffectR170BunMutationFenceSyncForStateFile(spill.file, () => {
    const dir = path.dirname(spill.file);
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      /* the caller's own write may still succeed */
    }
    maybeSweepSpillDir(dir);
    setOwnerOnly(dir, 0o700);
    try {
      writeFileSync(spill.file, spill.contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch {
      /* exists already, or the caller's own persist attempt will report it */
    }
    // Always applied: covers the file just created and tightens a pre-existing
    // loose one the caller is about to reuse.
    setOwnerOnly(spill.file, 0o600);
  });
}

/**
 * Kernel-routed spill write (ruling 1366): create-exclusive semantics
 * preserved via CAS-null fs.write; dedup when the file already exists.
 * Best-effort like `writeSpillFile`: never throws.
 */
export async function writeSpillFileGuarded(
  kernel: KernelClient,
  workspace: string,
  spill: { file: string; contents: string },
): Promise<void> {
  try {
    if (existsSync(spill.file)) return;
    const rel = path.relative(path.resolve(workspace), spill.file);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return;
    const dir = path.dirname(spill.file);
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      /* kernel write below still reports honestly */
    }
    // No retention sweep here: ambient unlinks would bypass the kernel route (ruling 1366).
    setOwnerOnly(dir, 0o700);
    const result = await kernel.executeEffect({
      effectId: `spill-write-${randomBytes(8).toString("hex")}`,
      sandboxRoot: workspace,
      dispatch: {
        kind: "fs.write",
        spec: { path: rel, text: spill.contents, expectedPreimageDigest: null },
      },
    });
    void result;
  } catch {
    /* best-effort: never throws */
  }
}
/**
 * Under-admission (ruling 584): Guard `fs.write` on a spill/blob target before
 * materialising. Returns an error string on deny/ask/guard failure.
 */
export async function admitSpillWrite(
  spillFile: string,
  workspace: string = process.cwd(),
): Promise<string | undefined> {
  const refused = await admitPredsOutWrite(spillFile, workspace);
  if (refused === undefined) return undefined;
  return refused
    .replace(/^preds write refused:/, "spill refused:")
    .replace(/^preds write denied/, "spill denied")
    .replace(/^preds fs\.write requires approval/, "spill fs.write requires approval");
}

/**
 * NF-074(b): cap a tool result for the model. Under the cap, the text is
 * returned untouched (byte-identical). Over it, a line-aware prefix is kept
 * (≤ maxBytes AND ≤ maxTokens on the byte/4 estimate) and the full text is
 * offered for spill; the marker carries what R-tools-43 requires in spirit.
 * When `spillDir` / `blobCasWorkspace` is set, the plan *offers* a spill
 * payload; persist after Guard admit via `writeSpillFile` / `putBlob`
 * (ruling 584).
 */
/** Model/tool arg for lossless-resumable output continuation (internal design spec §8 #15). */
export const TOOL_OUTPUT_OFFSET_ARG = "outputOffset";

export function parseToolOutputContinuationOffset(args: Record<string, unknown>): number | undefined {
  const v = args[TOOL_OUTPUT_OFFSET_ARG];
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
  return undefined;
}

/** Strip continuation args before a tool or MCP server sees the payload. */
export function stripToolOutputContinuationArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (!(TOOL_OUTPUT_OFFSET_ARG in args)) return args;
  const next = { ...args };
  delete next[TOOL_OUTPUT_OFFSET_ARG];
  return next;
}

/**
 * Continue a truncated tool result from a prior `nextOffset` (CBM / internal design spec §8 #15 reduced).
 */
export function planToolOutputFromOffset(
  output: string,
  startOffset: number,
  opts: ToolOutputCapOptions = {},
): ToolOutputPlan {
  const text = typeof output === "string" ? output : "";
  const off = Math.max(0, Math.floor(startOffset));
  if (off === 0) return planToolOutputCap(text, opts);
  const slice = Buffer.from(text, "utf8").subarray(off).toString("utf8");
  const plan = planToolOutputCap(slice, opts);
  const base = plan.truncated;
  if (base !== undefined) {
    plan.truncated = { ...base, nextOffset: off + base.nextOffset };
  }
  return plan;
}

export function planToolOutputCap(output: string, opts: ToolOutputCapOptions = {}): ToolOutputPlan {
  const text = typeof output === "string" ? output : "";
  const maxBytes = opts.maxBytes ?? MAX_RESULT_BYTES;
  const maxTokens = opts.maxTokens ?? MAX_RESULT_TOKENS;
  const maxStream = opts.maxStreamBytes ?? MAX_TOOL_STREAM_BYTES;
  const bytes = Buffer.byteLength(text, "utf8");
  const tokens = estimateTokens(text);

  // The stream cap is a safety bound, not a cap: a tool whose capture itself
  // exceeds it fails the call (refusing to spill a stream that was already
  // clipped upstream). It is checked before the under-cap fast path so a
  // caller-supplied limit always applies.
  if (bytes > maxStream) {
    const note = `[output too large: ${bytes} bytes exceeds the ${maxStream} byte per-call limit; not spilled]`;
    return {
      text: note,
      truncated: { reason: "bytes", omittedBytes: bytes, omittedLines: text.split("\n").length, nextOffset: 0 },
    };
  }

  if (bytes <= maxBytes && tokens <= maxTokens) return { text };

  const tokenBinding = maxTokens * BYTES_PER_TOKEN_ESTIMATE < maxBytes;
  const byteBudget = Math.max(1, Math.min(maxBytes, maxTokens * BYTES_PER_TOKEN_ESTIMATE));
  const reason: "bytes" | "tokens" = tokenBinding && tokens > maxTokens ? "tokens" : "bytes";

  let kept = text;
  if (bytes > byteBudget) {
    const sliced = Buffer.from(text, "utf8").subarray(0, byteBudget).toString("utf8");
    const candidate = sliced.endsWith("\uFFFD") ? sliced.slice(0, -1) : sliced;
    const lastNewline = candidate.lastIndexOf("\n");
    kept = lastNewline > candidate.length / 2 ? candidate.slice(0, lastNewline + 1) : candidate;
  }
  const keptBytes = Buffer.byteLength(kept, "utf8");
  const omittedBytes = Math.max(0, bytes - keptBytes);
  const omittedLines = Math.max(0, text.split("\n").length - (kept === "" ? 0 : kept.split("\n").length));
  const nextOffset = keptBytes;

  let spillPath: string | undefined;
  let artifactUri: string | undefined;
  let spill: { file: string; contents: string } | undefined;
  if (opts.blobCasWorkspace !== undefined && opts.blobCasWorkspace !== "") {
    const hash = sha256Hex(text);
    spillPath = displayBlobBodyPath(opts.blobCasWorkspace, hash);
    artifactUri = artifactUriForHash(hash);
    // Defer CAS put until after Guard admit (ruling 584). Path mirrors putBlob.
    const absolute = blobBodyPath(blobsDir(opts.blobCasWorkspace), hash);
    if (absolute !== undefined) spill = { file: absolute, contents: text };
  } else if (opts.spillDir !== undefined && opts.spillDir !== "") {
    const hash = sha256Hex(text);
    artifactUri = artifactUriForHash(hash);
    const display = opts.displaySpillDir !== undefined && opts.displaySpillDir !== "" ? opts.displaySpillDir : opts.spillDir;
    spillPath = path.join(display, `${hash}.txt`).replace(/\\/g, "/");
    spill = { file: path.join(opts.spillDir, `${hash}.txt`), contents: text };
    // Persist is owned by the loop after Guard admit (ruling 584).
  }

  const parts = [
    `[truncated: ${bytes} \u2192 ${keptBytes} bytes (${maxTokens}-token model budget)`,
    spillPath !== undefined ? `full output: ${spillPath}` : "full output not spilled",
    artifactUri !== undefined ? `artifact: ${artifactUri}` : "",
    `omitted ${omittedBytes} bytes / ${omittedLines} lines`,
    `nextOffset: ${nextOffset}`,
  ].filter((part) => part !== "");
  const marker = parts.join("; ") + (spillPath !== undefined ? "; read the spill artifact or narrow the command]" : "]");
  const prefix = kept === "" || kept.endsWith("\n") ? kept : `${kept}\n`;
  return {
    text: `${prefix}${marker}`,
    truncated: { reason, omittedBytes, omittedLines, nextOffset, spillPath, artifactUri },
    spill,
  };
}
