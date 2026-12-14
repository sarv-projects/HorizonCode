/**
 * user-config-route.test.ts — registered-route delegation for theme/notify
 * persists under EffectHost-on (ruling 1398; closes 1376 TUI-site residual).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  clearUserConfigRouteForTests,
  defaultConfigPath,
  flushUserConfigWrites,
  persistNotifyConfig,
  persistThemeMode,
  setUserConfigRoute,
} from "../../src/core/config";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeConfig = hasRustKernel ? describe : describe.skip;
const APPROVE = { approve: async () => true };

describeConfig("user config route (ruling 1398)", () => {
  let workspace = "";
  let home = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-uconf-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "hz-uconf-home-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HOME: home,
      USERPROFILE: home,
      HZ_HOME_CONFIG_DIR: path.dirname(defaultConfigPath(home)),
    });
  });

  afterEach(async () => {
    clearUserConfigRouteForTests();
    await flushUserConfigWrites().catch(() => undefined);
    await kernel?.close().catch(() => undefined);
    kernel = undefined;
    restoreEnv(envSnap);
    try {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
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

  test("unrouted sync persists refuse; registered sync lands via chain + merges", async () => {
    expect(await persistThemeMode("dark", home)).toContain("ambient Bun write blocked");
    expect(await startKernel()).toBe("trusted");
    setUserConfigRoute(kernel!, APPROVE);
    expect(await persistThemeMode("dark", home)).toBeUndefined();
    await flushUserConfigWrites();
    expect(JSON.parse(readFileSync(defaultConfigPath(home), "utf8")).theme).toBe("dark");
    expect(await persistNotifyConfig({ bell: false }, home)).toBeUndefined();
    await flushUserConfigWrites();
    const merged = JSON.parse(readFileSync(defaultConfigPath(home), "utf8"));
    expect(merged.theme).toBe("dark");
    expect(merged.notify).toEqual({ bell: false });
  }, 60_000);

  test("clearing the route restores sync refusal", async () => {
    expect(await startKernel()).toBe("trusted");
    setUserConfigRoute(kernel!, APPROVE);
    clearUserConfigRouteForTests();
    expect(await persistThemeMode("light", home)).toContain("ambient Bun write blocked");
    expect(existsSync(defaultConfigPath(home))).toBe(false);
  }, 60_000);

  test("fs.write deny policy: routed persist never lands file", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    setUserConfigRoute(kernel!, APPROVE);
    await persistThemeMode("dark", home);
    await flushUserConfigWrites();
    expect(existsSync(defaultConfigPath(home))).toBe(false);
  }, 60_000);
});
