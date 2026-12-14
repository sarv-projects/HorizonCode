/**
 * memory-index-kernel-route.test.ts — kernel-routed MEMORY.md index append
 * with guard-ask lease flow under EffectHost-on (ruling 1396; closes the
 * 1192 MEMORY.md residual).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendRememberedFactToMemoryIndex,
  appendRememberedFactToMemoryIndexGuarded,
  clearMemoryIndexRouteForTests,
  MEMORY_FILE,
  setMemoryIndexRoute,
} from "../../src/core/memory/manifest";
import { stateRoot } from "../../src/core/paths";
import { memoryRememberTool } from "../../src/tools/memory-write";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeIndex = hasRustKernel ? describe : describe.skip;
const APPROVE = { approve: async () => true };

describeIndex("MEMORY.md index kernel route (ruling 1396)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-memidx-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HZ_MEMORY_SYNC_MEMORY_MD: "1",
    });
  });

  afterEach(async () => {
    clearMemoryIndexRouteForTests();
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

  function memoryFile(): string {
    return path.join(stateRoot(workspace), MEMORY_FILE);
  }

  test("guarded append lands bullet (ask approved); duplicate detected; sync skips", async () => {
    expect(appendRememberedFactToMemoryIndex(workspace, "ship it")).toBe("skipped");
    expect(await startKernel()).toBe("trusted");
    const first = await appendRememberedFactToMemoryIndexGuarded(kernel!, workspace, "ship it", APPROVE);
    expect(first).toBe("appended");
    expect(readFileSync(memoryFile(), "utf8")).toContain("- ship it");
    const again = await appendRememberedFactToMemoryIndexGuarded(kernel!, workspace, "ship it", APPROVE);
    expect(again).toBe("duplicate");
  }, 60_000);

  test("guarded append without approval: policy lease or decline, never half-state", async () => {
    expect(await startKernel()).toBe("trusted");
    let outcome: string | undefined;
    let threw = false;
    try {
      outcome = await appendRememberedFactToMemoryIndexGuarded(kernel!, workspace, "maybe fact");
    } catch {
      threw = true;
    }
    if (threw) {
      expect(existsSync(memoryFile())).toBe(false);
    } else {
      expect(outcome).toBe("appended");
      expect(readFileSync(memoryFile(), "utf8")).toContain("- maybe fact");
    }
  }, 60_000);

  test("memory_remember tool lands MEMORY.md bullet via registered route", async () => {
    expect(await startKernel()).toBe("trusted");
    setMemoryIndexRoute(kernel!, workspace);
    const ctx = {
      workspace,
      sessionId: "s-memidx-tool",
      guard: async () => ({ decision: "ask", reason: "ask" }),
      approve: async () => true,
    } as never;
    const result = await memoryRememberTool.execute({ content: "tool routed fact" }, ctx);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("MEMORY.md index updated");
    expect(readFileSync(memoryFile(), "utf8")).toContain("- tool routed fact");
  }, 60_000);

  test("fs.write deny policy refuses guarded append", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(appendRememberedFactToMemoryIndexGuarded(kernel!, workspace, "denied fact", APPROVE)).rejects.toThrow();
    expect(existsSync(memoryFile())).toBe(false);
  }, 60_000);
});
