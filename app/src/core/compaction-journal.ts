/**
 * Durable CompactionRecordV1 chain (ruling **296** reduced).
 *
 * Appends to `<kernel state>/compactions.jsonl` with a `.head` anchor on each
 * host compaction (history window, hold-swap, emergency context-window shrink).
 */

import { createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { canonicalJson, sha256Hex } from "./canon";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { appendJsonlSync } from "./jsonl-append";
import { writeJsonlHeadSync } from "./jsonl-chain-head";
import { anchorKeyForStateDir } from "./kernel";
import { kernelStateDir } from "./paths";
import type { KernelClient } from "./kernel-client";

export const COMPACTIONS_LEDGER_FILE = "compactions.jsonl";

export type CompactionTrigger = "history-window" | "hold-swap" | "emergency-context-window";

export interface CompactionRecordV1 {
  v: 1;
  id: string;
  seq: number;
  ts: string;
  sessionId?: string;
  trigger: CompactionTrigger;
  tokensBefore: number;
  tokensAfter: number;
  dropped: number;
  kept: number;
  window: number;
  summaryDigest: string;
  /** Reduced strategy tag; full doc 10 strategy set still open. */
  strategySet: string[];
  prevHash: string | null;
  hash: string;
}

const COMPACTION_PREIMAGE_FIELDS = [
  "v",
  "id",
  "seq",
  "ts",
  "sessionId",
  "trigger",
  "tokensBefore",
  "tokensAfter",
  "dropped",
  "kept",
  "window",
  "summaryDigest",
  "strategySet",
  "prevHash",
] as const;

function compactionPreimage(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of COMPACTION_PREIMAGE_FIELDS) {
    const val = record[field];
    if (field === "sessionId" && (val === undefined || val === null)) continue;
    out[field] = val === undefined ? null : val;
  }
  return out;
}

export function hashCompactionRecord(record: Omit<CompactionRecordV1, "hash">): string {
  return sha256Hex(canonicalJson(compactionPreimage(record as unknown as Record<string, unknown>)));
}

export function compactionAnchorDigest(
  record: CompactionRecordV1,
  env: Record<string, string | undefined> = process.env,
  stateDir?: string,
): string {
  const canonical = canonicalJson(compactionPreimage(record as unknown as Record<string, unknown>));
  const anchorKey =
    stateDir === undefined
      ? anchorKeyFromStateEnvOnly(env)
      : anchorKeyForStateDir(stateDir, env);
  if (anchorKey === undefined) return record.hash;
  return createHmac("sha256", anchorKey).update(canonical, "utf8").digest("hex");
}

function anchorKeyFromStateEnvOnly(env: Record<string, string | undefined>): Buffer | undefined {
  const raw = env.HZ_ANCHOR_KEY;
  const hex = typeof raw === "string" ? raw.trim() : "";
  if (hex === "" || hex === "0" || hex.toLowerCase() === "off") return undefined;
  if (hex.length % 2 !== 0 || hex.length < 32 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error("HZ_ANCHOR_KEY must be an even-length hex string of at least 32 characters");
  }
  return Buffer.from(hex, "hex");
}

export function compactionsLedgerPath(workspace: string): string {
  return path.join(kernelStateDir(workspace), COMPACTIONS_LEDGER_FILE);
}

function compactionTailFromText(text: string): { seq: number; prevHash: string | null } {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) return { seq: 0, prevHash: null };
  const lastLine = lines[lines.length - 1]!;
  try {
    const row = JSON.parse(lastLine) as CompactionRecordV1;
    if (row.v === 1 && typeof row.seq === "number" && typeof row.hash === "string") {
      return { seq: row.seq, prevHash: row.hash };
    }
  } catch {
    /* legacy row — chain from line count only */
  }
  return { seq: lines.length, prevHash: null };
}

function readCompactionTailHash(file: string): { seq: number; prevHash: string | null } {
  if (!existsSync(file)) return { seq: 0, prevHash: null };
  return compactionTailFromText(readFileSync(file, "utf8"));
}

export interface AppendCompactionRecordInput {
  sessionId?: string;
  trigger: CompactionTrigger;
  tokensBefore: number;
  tokensAfter: number;
  dropped: number;
  kept: number;
  window: number;
  summaryDigest: string;
}

/** Shared record construction for sync + kernel routes (ruling 1370). */
function buildCompactionRecord(
  tail: { seq: number; prevHash: string | null },
  input: AppendCompactionRecordInput,
): CompactionRecordV1 {
  const base: Omit<CompactionRecordV1, "hash"> = {
    v: 1,
    id: randomUUID(),
    seq: tail.seq + 1,
    ts: new Date().toISOString(),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    trigger: input.trigger,
    tokensBefore: input.tokensBefore,
    tokensAfter: input.tokensAfter,
    dropped: input.dropped,
    kept: input.kept,
    window: input.window,
    summaryDigest: input.summaryDigest,
    strategySet: input.trigger === "hold-swap" ? ["digest", "hold-swap"] : ["digest", "verbatim-tail"],
    prevHash: tail.prevHash,
  };
  return { ...base, hash: hashCompactionRecord(base) };
}

/**
 * Kernel-routed ledger append + chain head (ruling 1370, closes 1200 OPEN):
 * both land via kernel `fs.write` CAS. Best-effort like the sync path —
 * returns undefined on any refusal/failure, never throws.
 */
export async function appendCompactionRecordGuarded(
  kernel: KernelClient,
  workspace: string,
  input: AppendCompactionRecordInput,
): Promise<CompactionRecordV1 | undefined> {
  try {
    const file = compactionsLedgerPath(workspace);
    const rel = path.relative(path.resolve(workspace), path.resolve(file));
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    mkdirSync(path.dirname(file), { recursive: true });
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    const record = buildCompactionRecord(compactionTailFromText(current), input);
    const ledger = await kernel.executeEffect({
      effectId: `compaction-ledger-${randomUUID()}`,
      sandboxRoot: workspace,
      dispatch: {
        kind: "fs.write",
        spec: {
          path: rel,
          text: `${current}${JSON.stringify(record)}\n`,
          expectedPreimageDigest: existsSync(file) ? sha256Hex(current) : null,
        },
      },
    });
    if (ledger.verdict !== "settled") return undefined;
    const headFile = `${file}.head`;
    const headCurrent = existsSync(headFile) ? readFileSync(headFile, "utf8") : "";
    const head = await kernel.executeEffect({
      effectId: `compaction-head-${randomUUID()}`,
      sandboxRoot: workspace,
      dispatch: {
        kind: "fs.write",
        spec: {
          path: `${rel}.head`,
          text: `${canonicalJson({ seq: record.seq, hash: compactionAnchorDigest(record, process.env, kernelStateDir(workspace)) })}\n`,
          expectedPreimageDigest: existsSync(headFile) ? sha256Hex(headCurrent) : null,
        },
      },
    });
    if (head.verdict !== "settled") return undefined;
    return record;
  } catch {
    return undefined;
  }
}
/** Append one CompactionRecordV1 and refresh `.head` (non-fatal on failure). */
export function appendCompactionRecord(workspace: string, input: AppendCompactionRecordInput): CompactionRecordV1 | undefined {
  // Ruling 1200: under EffectHost-on skip ambient Bun compaction ledger append (best-effort; OwnerLog route OPEN).
  if (effectHostKernelMode(process.env) !== "off") return undefined;
  try {
    const file = compactionsLedgerPath(workspace);
    mkdirSync(path.dirname(file), { recursive: true });
    const record = buildCompactionRecord(readCompactionTailHash(file), input);
    appendJsonlSync(file, `${JSON.stringify(record)}\n`);
    writeJsonlHeadSync(file, record.seq, compactionAnchorDigest(record, process.env, kernelStateDir(workspace)));
    return record;
  } catch {
    return undefined;
  }
}
