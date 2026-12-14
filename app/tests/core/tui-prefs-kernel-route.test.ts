/**
 * tui-prefs-kernel-route.test.ts — kernel home.write routes for TUI model +
 * session preferences under EffectHost-on (ruling 1394; closes 1177 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  clearModelPrefsRouteForTests,
  defaultModelPrefsPath,
  flushModelPreferenceWrites,
  loadModelPreferences,
  recordRecentModel,
  recordRecentModelViaKernel,
  saveModelPreferences,
  saveModelPreferencesViaKernel,
  setModelPrefsRoute,
  toggleFavoriteModel,
  toggleFavoriteModelViaKernel,
} from "../../src/tui/model-preferences";
import {
  clearSessionPrefsRouteForTests,
  defaultSessionPrefsPath,
  flushSessionPreferenceWrites,
  loadSessionPreferences,
  saveSessionPreferences,
  saveSessionPreferencesViaKernel,
  setSessionPrefsRoute,
  togglePinnedSession,
  togglePinnedSessionViaKernel,
} from "../../src/tui/session-preferences";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describePrefs = hasRustKernel ? describe : describe.skip;
const APPROVE = { approve: async () => true };

describePrefs("TUI prefs kernel routes (ruling 1394)", () => {
  let workspace = "";
  let home = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-prefs-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "hz-prefs-home-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HOME: home,
      USERPROFILE: home,
      HZ_HOME_CONFIG_DIR: path.dirname(defaultModelPrefsPath(home)),
    });
  });

  afterEach(async () => {
    clearModelPrefsRouteForTests();
    clearSessionPrefsRouteForTests();
    await flushModelPreferenceWrites().catch(() => undefined);
    await flushSessionPreferenceWrites().catch(() => undefined);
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

  test("model prefs: sync refuses unrouted; guarded lands; toggles work", async () => {
    const file = defaultModelPrefsPath(home);
    expect(saveModelPreferences({ favorites: ["m1"], recent: [] }, file)).toBe(false);
    expect(await startKernel()).toBe("trusted");
    expect(await saveModelPreferencesViaKernel(kernel!, { favorites: ["m1", "m1"], recent: ["m2"] }, file, APPROVE)).toBe(true);
    expect(loadModelPreferences(file)).toEqual({ favorites: ["m1"], recent: ["m2"] });
    const toggled = await toggleFavoriteModelViaKernel(kernel!, "m3", file, APPROVE);
    expect(toggled.added).toBe(true);
    expect(toggled.favorites).toEqual(["m3", "m1"]);
    const recent = await recordRecentModelViaKernel(kernel!, "m1", file, APPROVE);
    expect(recent[0]).toBe("m1");
    expect(loadModelPreferences(file).recent[0]).toBe("m1");
  }, 60_000);

  test("session prefs: guarded lands; registered sync lands via chain", async () => {
    expect(await startKernel()).toBe("trusted");
    const file = defaultSessionPrefsPath(home);
    expect(await saveSessionPreferencesViaKernel(kernel!, { pinned: ["s1"], allProjects: true }, file, APPROVE)).toBe(true);
    expect(loadSessionPreferences(file).pinned).toEqual(["s1"]);
    const toggled = await togglePinnedSessionViaKernel(kernel!, "s2", file, APPROVE);
    expect(toggled.isPinned).toBe(true);
    setSessionPrefsRoute(kernel!, workspace, APPROVE);
    expect(saveSessionPreferences({ pinned: ["s9"], allProjects: false }, file)).toBe(true);
    await flushSessionPreferenceWrites();
    expect(loadSessionPreferences(file).pinned).toEqual(["s9"]);
  }, 60_000);

  test("registered model sync toggle lands via chain", async () => {
    expect(await startKernel()).toBe("trusted");
    setModelPrefsRoute(kernel!, workspace, APPROVE);
    const toggled = toggleFavoriteModel("m9", defaultModelPrefsPath(home));
    expect(toggled.added).toBe(true);
    await flushModelPreferenceWrites();
    expect(loadModelPreferences(defaultModelPrefsPath(home)).favorites).toContain("m9");
    expect(recordRecentModel("m9")).toEqual(["m9"]);
    await flushModelPreferenceWrites();
    expect(loadModelPreferences(defaultModelPrefsPath(home)).recent).toEqual(["m9"]);
  }, 60_000);

  test("fs.write deny policy: guarded saves return false, no files", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    expect(await saveModelPreferencesViaKernel(kernel!, { favorites: ["m1"], recent: [] }, defaultModelPrefsPath(home), APPROVE)).toBe(false);
    expect(existsSync(defaultModelPrefsPath(home))).toBe(false);
    expect(await saveSessionPreferencesViaKernel(kernel!, { pinned: ["s1"] }, defaultSessionPrefsPath(home), APPROVE)).toBe(false);
    expect(existsSync(defaultSessionPrefsPath(home))).toBe(false);
    expect(togglePinnedSession("s1", defaultSessionPrefsPath(home)).isPinned).toBe(true);
  }, 60_000);
});
