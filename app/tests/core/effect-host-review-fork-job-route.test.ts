/**
 * Ruling 1165 — review-fork job file under EffectHost-on routes OwnerLog
 * (or refuses); never ambient Bun writeFileSync reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import {
  buildReviewFork,
  parentPrefixRecord,
  spawnDetachedReviewFork,
  type ReviewForkSpend,
} from "../../src/core/review";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeSpend(): ReviewForkSpend & { reserved: Array<{ usd: number }> } {
  const reserved: Array<{ usd: number }> = [];
  return {
    reserved,
    reserve(usd: number) {
      reserved.push({ usd });
      return { id: "res-eh-1" };
    },
    settle() {},
    release() {},
  };
}

describe("review-fork job EffectHost OwnerLog (ruling 1165)", () => {
  test(
    "EffectHost-on job persist routes or refuses — never silent ambient Bun reopen",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-rfj-eh-ws-");
      dirs.push(workspace);
      const stateDir = path.join(workspace, ".hz", "state");
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
        HZ_REVIEW_FORK: "1",
      });
      try {
        const spend = fakeSpend();
        const notices: string[] = [];
        const outcome = await spawnDetachedReviewFork({
          spec: buildReviewFork({
            parentPrefix: parentPrefixRecord("SYSTEM: test\n"),
            transcript: [{ id: "msg_1", type: "user", summary: "review" }],
            workspace,
            stateDir,
          }),
          model: "mock-1",
          providerName: "mock",
          workspace,
          stateDir,
          spend,
          reserveUsd: 0.01,
          spawnWorker: () => ({ pid: 9999 }),
          onNotice: (m) => notices.push(m),
        });
        const jobsDir = path.join(stateDir, "review-fork-jobs");
        const jobs = existsSync(jobsDir) ? readdirSync(jobsDir).filter((n) => n.endsWith(".ndjson")) : [];
        if (outcome.status === "spawned") {
          expect(jobs.length).toBe(1);
        } else {
          expect(outcome.status).toBe("refused");
          expect(`${outcome.detail ?? ""}\n${notices.join("\n")}`).toMatch(
            /effect-host|refused|kernel|ambient/i,
          );
          expect(jobs).toEqual([]);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
