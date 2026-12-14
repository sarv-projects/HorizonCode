/**
 * unknown-evidence.ts — reduced R169 export evidence bundle (observe-only JSON, ruling 282).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { Receipt } from "../contracts";
import type { UnknownEffectRow } from "./effect-unknown-list";
import type { EffectRecord } from "./effect-host";
import { withEffectR170BunMutationFenceSyncForStateFile } from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { findReceiptForUnknownTarget } from "./unknown-receipt-lookup";
import { metricContract } from "./metrics";
import { stateRoot } from "./paths";
import { randomBytes } from "node:crypto";
import { sha256Hex } from "./canon";
import type { KernelClient } from "./kernel-client";
import { maskSecrets } from "./compaction";

/** H-7: contracted form of `/unknown export` effect count (ruling 574). */
export function unknownExportPublication(input: { effectCount: number }): string[] {
  return [
    metricContract({
      metric: "unknown export effects",
      anchor: "none — this /unknown export invocation",
      population: "unreconciled UNKNOWN effects included in the evidence bundle",
      excludes: "none — count is the exported row length",
      value: input.effectCount,
    }),
  ];
}

export interface UnknownEvidenceBundleV1 {
  version: 1;
  sessionId: string;
  exportedAt: string;
  effects: Array<{
    effectId: string;
    tool: string;
    callId: string;
    receiptId?: string;
    record?: EffectRecord;
    receipt?: Receipt;
  }>;
}

export function buildUnknownEvidenceBundle(opts: {
  workspace: string;
  sessionId: string;
  rows: readonly UnknownEffectRow[];
  getRecord: (effectId: string) => EffectRecord | undefined;
  exportedAt?: string;
}): UnknownEvidenceBundleV1 {
  const exportedAt = opts.exportedAt ?? new Date().toISOString();
  const effects = opts.rows.map((row) => {
    const record = opts.getRecord(row.effectId);
    const receipt =
      findReceiptForUnknownTarget(opts.workspace, row.receiptId ?? row.effectId) ??
      (row.receiptId ? findReceiptForUnknownTarget(opts.workspace, row.receiptId) : undefined);
    return {
      effectId: row.effectId,
      tool: row.tool,
      callId: row.callId,
      receiptId: row.receiptId,
      ...(record ? { record } : {}),
      ...(receipt ? { receipt } : {}),
    };
  });
  return { version: 1, sessionId: opts.sessionId, exportedAt, effects };
}

export function defaultUnknownEvidencePath(workspace: string, sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(stateRoot(workspace), "exports", `unknown-evidence-${safe}-${stamp}.json`);
}

/** Masked bundle text shared by sync + kernel routes (ruling 1374). */
function unknownEvidenceText(bundle: UnknownEvidenceBundleV1): string {
  return maskSecrets(JSON.stringify(bundle, null, 2) + "\n");
}

/**
 * Kernel-routed bundle write (ruling 1374, closes 1187 unknown OPEN):
 * masked text lands via kernel `fs.write` CAS.
 */
export async function writeUnknownEvidenceBundleGuarded(
  kernel: KernelClient,
  workspace: string,
  bundle: UnknownEvidenceBundleV1,
  outPath?: string,
): Promise<string> {
  const target = outPath ?? defaultUnknownEvidencePath(workspace, bundle.sessionId);
  const rel = path.relative(path.resolve(workspace), path.resolve(target));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("[effect-host-kernel] writeUnknownEvidenceBundleGuarded refused: target outside workspace cannot kernel-write");
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const text = unknownEvidenceText(bundle);
  const result = await kernel.executeEffect({
    effectId: `unknown-evidence-${randomBytes(8).toString("hex")}`,
    sandboxRoot: workspace,
    dispatch: {
      kind: "fs.write",
      spec: {
        path: rel,
        text,
        expectedPreimageDigest: existsSync(target) ? sha256Hex(readFileSync(target, "utf8")) : null,
      },
    },
  });
  if (result.verdict !== "settled") {
    throw new Error(`[effect-host-kernel] writeUnknownEvidenceBundle kernel write not settled (verdict ${result.verdict}); refusing to continue`);
  }
  return target;
}
export function writeUnknownEvidenceBundle(
  workspace: string,
  bundle: UnknownEvidenceBundleV1,
  outPath?: string,
): string {
  // Ruling 1187: under EffectHost-on refuse ambient Bun unknown-evidence write (OwnerLog route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    throw new Error(
      "[effect-host-kernel] writeUnknownEvidenceBundle refused: ambient Bun write blocked under EffectHost",
    );
  }
  const target = outPath ?? defaultUnknownEvidencePath(workspace, bundle.sessionId);
  // P0-3/1040: Bun R170 fence around unknown-evidence export write (EffectHost off only).
  withEffectR170BunMutationFenceSyncForStateFile(target, () => {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, unknownEvidenceText(bundle), { mode: 0o600 });
  });
  return target;
}
