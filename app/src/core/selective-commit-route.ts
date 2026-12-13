/**
 * selective-commit-route.ts — TS half of selective commit (ruling **1304**).
 *
 * Takes the read-only preview from `selective-commit-preview.ts` (ruling
 * 1288), keeps only `wouldCommit` (agent-only) files, pins each to its
 * current on-disk sha256, and dispatches the kernel `git.commit` effect:
 * the kernel stages exactly those files through a private temp index and
 * commits under the OwnerLog, so foreign edits and pre-staged changes are
 * never swept in. Guard admission runs kernel-side (each pinned file maps
 * to an `fs.write` guard target, batch precedent).
 */

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "../contracts";
import type { KernelClient } from "./kernel-client";
import type { SelectiveCommitPreview } from "./selective-commit-preview";

export interface SelectiveCommitRouteOutcome {
  ok: boolean;
  commitSha?: string;
  committedFiles?: string[];
  indexSynced?: boolean;
  error?: string;
}

export async function tryKernelSelectiveCommitRoute(
  kernel: KernelClient,
  workspace: string,
  sessionId: string,
  effectId: string,
  preview: SelectiveCommitPreview,
  message: string,
): Promise<SelectiveCommitRouteOutcome> {
  if (typeof message !== "string" || message.trim() === "") {
    return { ok: false, error: "git.commit requires a non-empty message" };
  }
  const files: Array<{ path: string; sha256: string } | { path: string; deleted: true }> = [];
  for (const file of preview.files) {
    if (!file.wouldCommit) continue;
    // Deletion pin (ruling **1309**): kernel requires the file already absent.
    if (file.deleted === true) {
      files.push({ path: file.rel, deleted: true });
      continue;
    }
    let content: string;
    try {
      content = readFileSync(file.resolved, "utf8");
    } catch {
      return { ok: false, error: `git.commit cannot read pinned file ${file.rel} (missing on disk)` };
    }
    files.push({ path: file.rel, sha256: sha256Hex(content) });
  }
  if (files.length === 0) {
    return { ok: false, error: "git.commit: no agent-only files to commit in preview" };
  }

  let result: unknown;
  try {
    result = await kernel.executeEffect({
      effectId,
      sandboxRoot: path.resolve(workspace),
      sessionId,
      dispatch: {
        kind: "git.commit",
        spec: { message: message.trim(), files },
      },
    });
  } catch (err) {
    return {
      ok: false,
      error: `git.commit refused: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const typed = result as {
    verdict?: string;
    commitSha?: string;
    contentDigest?: string;
    committedFiles?: string[];
    indexSynced?: boolean;
  };

  if (typed.verdict === "settled") {
    return {
      ok: true,
      commitSha: typed.commitSha ?? typed.contentDigest,
      committedFiles: typed.committedFiles ?? files.map((f) => f.path),
      indexSynced: typed.indexSynced,
    };
  }
  return {
    ok: false,
    error: `git.commit outcome unknown (verdict ${typed.verdict ?? "missing"}); check git log/status before retrying`,
  };
}
