/**
 * paths-kernel-route.test.ts — kernel-routed harness .gitignore persist +
 * legacy→canonical state copy under EffectHost-on (ruling 1385; closes
 * the 1204 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import {
  clearPathsKernelRouteForTests,
  ensureHarnessGitignore,
  ensureHarnessGitignoreGuarded,
  flushPathsKernelWrites,
  setPathsKernelRoute,
  stateRoot,
  workspaceStateDir,
  workspaceStateFile,
} from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describePaths = hasRustKernel ? describe : describe.skip;

describePaths("paths kernel route (ruling 1385)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-paths-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearPathsKernelRouteForTests();
    await flushPathsKernelWrites().catch(() => undefined);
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

  test("harness gitignore: unrouted skip; guarded lands; registered sync lands via chain", async () => {
    const file = path.join(workspace, ".hz", ".gitignore");
    expect(ensureHarnessGitignore(workspace)).toBe(file);
    expect(existsSync(file)).toBe(false);
    expect(await startKernel()).toBe("trusted");
    await ensureHarnessGitignoreGuarded(kernel!, workspace);
    expect(readFileSync(file, "utf8")).toBe("*\n");
    // Registered sync path: delete + re-ensure lands via chain.
    rmSync(file, { force: true });
    setPathsKernelRoute(kernel!, workspace);
    ensureHarnessGitignore(workspace);
    await flushPathsKernelWrites();
    expect(readFileSync(file, "utf8")).toBe("*\n");
  }, 60_000);

  test("legacy state file migrates via kernel when routed; skips unrouted", async () => {
    const legacy = path.join(stateRoot(workspace), "legacy.db");
    mkdirSync(path.dirname(legacy), { recursive: true });
    writeFileSync(legacy, "legacy-bytes");
    const target = workspaceStateFile(workspace, "legacy.db");
    expect(existsSync(target)).toBe(false);
    expect(await startKernel()).toBe("trusted");
    setPathsKernelRoute(kernel!, workspace);
    workspaceStateFile(workspace, "legacy.db");
    await flushPathsKernelWrites();
    expect(readFileSync(target, "utf8")).toBe("legacy-bytes");
    expect(readFileSync(legacy, "utf8")).toBe("legacy-bytes");
  }, 60_000);

  test("fs.write deny policy refuses guarded gitignore (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(ensureHarnessGitignoreGuarded(kernel!, workspace)).rejects.toThrow();
    expect(existsSync(path.join(workspace, ".hz", ".gitignore"))).toBe(false);
  }, 60_000);
});
