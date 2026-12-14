/**
 * eval-seed-runtime-route.test.ts — runtime-executor scratch seeding via a
 * self-constructed kernel under EffectHost-on (ruling 1395; closes the
 * 1391 runtime-path residual).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { makeRuntimeExecutor } from "../../src/core/eval-executor";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeRuntimeSeed = hasRustKernel ? describe : describe.skip;

describeRuntimeSeed("eval runtime seed kernel route (ruling 1395)", () => {
  let rootDir = "";
  let envSnap: EnvSnapshot;

  beforeEach(() => {
    envSnap = snapshotEnv();
    rootDir = mkdtempSync(path.join(tmpdir(), "hz-seedrt-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(() => {
    restoreEnv(envSnap);
    try {
      rmSync(rootDir, { recursive: true, force: true });
    } catch {
      /* Windows handles still open; OS reclaims */
    }
  });

  test("runtime executor seeds scratch workspace via kernel", async () => {
    const handle = makeRuntimeExecutor({
      mock: true,
      rootDir,
      keepWorkspaces: true,
      files: { "seed.txt": "seeded-by-kernel", "sub/nested.txt": "nested" },
    });
    const result = await handle.executor({
      id: "c-seed-1",
      from: "pm",
      task: "say hi",
      setup: { tools: [] },
      assertions: [{ kind: "terminal", value: "succeeded" }],
    } as never);
    expect(typeof result.terminal).toBe("string");
    const kept = handle.keptWorkspaces();
    expect(kept).toHaveLength(1);
    expect(existsSync(path.join(kept[0]!, "seed.txt"))).toBe(true);
    expect(readFileSync(path.join(kept[0]!, "seed.txt"), "utf8")).toBe("seeded-by-kernel");
    expect(readFileSync(path.join(kept[0]!, "sub", "nested.txt"), "utf8")).toBe("nested");
    rmSync(kept[0]!, { recursive: true, force: true });
  }, 120_000);
});
