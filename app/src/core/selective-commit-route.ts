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
import type { ApprovalRequest, GuardAction } from "../contracts";
import { sha256Hex } from "../contracts";
import { guardEffectivelyAllows } from "./guard-g1-wire";
import type { KernelClient } from "./kernel-client";
import type { SelectiveCommitPreview } from "./selective-commit-preview";

export interface SelectiveCommitRouteOutcome {
  ok: boolean;
  commitSha?: string;
  committedFiles?: string[];
  indexSynced?: boolean;
  error?: string;
}

export interface SelectiveCommitRouteOpts {
  /** Approval callback for guard `ask` (ruling **1315**); absent declines asks. */
  approve?: (req: ApprovalRequest, action: GuardAction) => Promise<boolean>;
  leaseTtlMs?: number;
}

export async function tryKernelSelectiveCommitRoute(
  kernel: KernelClient,
  workspace: string,
  sessionId: string,
  effectId: string,
  preview: SelectiveCommitPreview,
  message: string,
  opts: SelectiveCommitRouteOpts = {},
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

  // Guard pre-check (ruling **1315**, home-route pattern): the kernel
  // re-authorizes every file itself; this prompt exists so a human sees the
  // ask before dispatch instead of learning from a kernel refusal.
  let leaseId: string | undefined;
  for (const file of files) {
    const absTarget = path.join(path.resolve(workspace), file.path);
    const action: GuardAction = { kind: "fs.write", target: absTarget };
    const decision = await kernel.checkGuard(action, undefined, undefined, sessionId);
    if (decision.decision === "deny") {
      return { ok: false, error: `denied by policy for ${file.path}: ${decision.reason ?? "git.commit refused"}` };
    }
    if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
      const approved =
        opts.approve !== undefined
          ? await opts.approve(
              {
                title: `Commit ${file.path}`,
                detail: `selective commit of ${file.path} (git.commit)`,
                kind: "fs.write",
              },
              action,
            )
          : false;
      if (!approved) return { ok: false, error: `declined by user (git.commit approval for ${file.path})` };
      if (leaseId === undefined) {
        const lease = await kernel.makeLease("fs.write", absTarget, opts.leaseTtlMs ?? 120_000, sessionId);
        leaseId = lease.leaseId;
      }
    }
  }

  let result: unknown;
  try {
    result = await kernel.executeEffect({
      effectId,
      sandboxRoot: path.resolve(workspace),
      sessionId,
      ...(leaseId !== undefined ? { leaseId } : {}),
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
