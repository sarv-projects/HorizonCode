/**
 * analytics-kernel-route.test.ts — kernel-routed analytics appends
 * under EffectHost-on (ruling 1365; closes the 1179 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { appendAnalyticsEvent, defaultAnalyticsLogPath } from "../../src/core/analytics-log";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeAnalytics = hasRustKernel ? describe : describe.skip;

describeAnalytics("analytics kernel route (ruling 1365)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-an-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HZ_ANALYTICS_LOG: "1",
    });
  });

  afterEach(async () => {
    await kernel?.close().catch(() => undefined);
    kernel = undefined;
    restoreEnv(envSnap);
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* Windows handles still open; OS reclaims */
    }
  });

  function startKernel(stateDir?: string): Promise<string> {
    kernel = new KernelClient({
      workspace,
      stateDir: stateDir ?? path.join(workspaceStateDir(workspace), "kernel"),
    });
    return kernel.start();
  }

  test("guarded append lands NDJSON row via kernel under EffectHost-on", async () => {
    expect(await startKernel()).toBe("trusted");
    const file = await appendAnalyticsEvent({
      workspace,
      event: "provider.usage",
      kernel: kernel!,
      model: "scripted-1",
      costMicroUsd: 42,
    });
    expect(file).toBe(defaultAnalyticsLogPath(workspace));
    const text = readFileSync(file!, "utf8");
    expect(text).toContain("provider.usage");
    expect(text).toContain("scripted-1");
    const second = await appendAnalyticsEvent({
      workspace,
      event: "guard.decision",
      kernel: kernel!,
      terminal: "done",
    });
    expect(second).toBe(file);
    expect(readFileSync(file!, "utf8")).toContain("guard.decision");
  }, 60_000);

  test("guarded append refuses on fs.write deny policy (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const file = await appendAnalyticsEvent({
      workspace,
      event: "provider.usage",
      kernel: kernel!,
    });
    expect(file).toBeUndefined();
    expect(existsSync(defaultAnalyticsLogPath(workspace))).toBe(false);
  }, 60_000);
});
