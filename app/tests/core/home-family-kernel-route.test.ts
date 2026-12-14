/**
 * home-family-kernel-route.test.ts — kernel home.write routes for trust
 * store + theme/notify persist under EffectHost-on (ruling 1376; closes
 * 1172 + 1173 OPENs).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { saveTrustStore, saveTrustStoreViaKernel, trustStorePath } from "../../src/core/trust";
import { persistNotifyConfig, persistNotifyConfigViaKernel, persistThemeMode, persistThemeModeViaKernel, defaultConfigPath } from "../../src/core/config";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeHome = hasRustKernel ? describe : describe.skip;

describeHome("home family kernel routes (ruling 1376)", () => {
  let workspace = "";
  let home = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-home-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "hz-home-dir-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HOME: home,
      USERPROFILE: home,
      HZ_HOME_CONFIG_DIR: path.dirname(trustStorePath(home)),
    });
  });

  afterEach(async () => {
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

  test("guarded trust store lands; sync writer still refuses", async () => {
    expect(await startKernel()).toBe("trusted");
    const store = { version: 1, records: [] };
    expect(await saveTrustStoreViaKernel(kernel!, home, store, { approve: async () => true })).toBeUndefined();
    expect(existsSync(trustStorePath(home))).toBe(true);
    expect(JSON.parse(readFileSync(trustStorePath(home), "utf8")).version).toBe(1);
    const refused = await saveTrustStore(home, store);
    expect(refused).toContain("ambient Bun write blocked");
  }, 60_000);

  test("guarded theme + notify persist merge into user config; sync refuse", async () => {
    expect(await startKernel()).toBe("trusted");
    expect(await persistThemeModeViaKernel(kernel!, "dark", home, { approve: async () => true })).toBeUndefined();
    const file = defaultConfigPath(home);
    expect(JSON.parse(readFileSync(file, "utf8")).theme).toBe("dark");
    expect(await persistNotifyConfigViaKernel(kernel!, { bell: false }, home, { approve: async () => true })).toBeUndefined();
    const merged = JSON.parse(readFileSync(file, "utf8"));
    expect(merged.theme).toBe("dark");
    expect(merged.notify).toEqual({ bell: false });
    expect(await persistThemeMode("light", home)).toContain("ambient Bun write blocked");
    expect(await persistNotifyConfig({ bell: true }, home)).toContain("ambient Bun write blocked");
  }, 60_000);

  test("fs.write deny policy refuses guarded trust write", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const refused = await saveTrustStoreViaKernel(kernel!, home, { version: 1, records: [] });
    expect(refused).toBeDefined();
    expect(existsSync(trustStorePath(home))).toBe(false);
  }, 60_000);
});
