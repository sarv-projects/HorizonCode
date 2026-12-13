/**
 * Sync `.head` anchors for append-only JSONL chains (ruling **296** reduced).
 */

import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { canonicalJson } from "./canon";
import { withEffectR170BunMutationFenceSyncForStateFile } from "./effect-r170-bun-mutation-fence";

/**
 * Ruling 1262: spine Bun JSONL `.head` writers (1214) are not product OwnerLog.
 * Always false until a kernel OwnerLog JSONL-head route exists.
 */
export function jsonlChainHeadIsOwnerLog(): boolean {
  return false;
}

export function writeJsonlHeadSync(file: string, seq: number, hash: string): void {
  const tmp = `${file}.head.tmp`;
  // P0-3/1044: Bun R170 fence when JSONL .head anchors land under workspace state.
  withEffectR170BunMutationFenceSyncForStateFile(file, () => {
    writeFileSync(tmp, `${canonicalJson({ seq, hash })}\n`, "utf8");
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* best-effort */
    }
    renameSync(tmp, `${file}.head`);
    try {
      chmodSync(`${file}.head`, 0o600);
    } catch {
      /* best-effort */
    }
  });
}
