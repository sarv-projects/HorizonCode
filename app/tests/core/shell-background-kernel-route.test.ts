/**
 * shell-background-kernel-route.test.ts — kernel-routed background spill
 * writes under EffectHost-on (ruling 1380; closes the 1195 spill OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendBackgroundCapture,
  appendBackgroundSpillGuarded,
  backgroundCapture,
  beginBackgroundCapture,
  clearAllAutoBackgrounds,
  clearShellBackgroundRouteForTests,
  setShellBackgroundRoute,
  writeBackgroundSpillGuarded,
} from "../../src/core/shell-auto-background";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeBg = hasRustKernel ? describe : describe.skip;

describeBg("shell background spill kernel route (ruling 1380)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-bg-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearShellBackgroundRouteForTests();
    clearAllAutoBackgrounds();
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

  function logPath(name: string): string {
    return path.join(workspaceStateDir(workspace), "spills", name);
  }

  test("guarded spill write + append land in order", async () => {
    expect(await startKernel()).toBe("trusted");
    const file = logPath("bg1.log");
    await writeBackgroundSpillGuarded(kernel!, workspace, file, "init\n");
    await appendBackgroundSpillGuarded(kernel!, workspace, file, "more\n");
    expect(readFileSync(file, "utf8")).toBe("init\nmore\n");
  }, 60_000);

  test("registered route spills begin + streamed chunks via kernel", async () => {
    expect(await startKernel()).toBe("trusted");
    setShellBackgroundRoute(kernel!, workspace);
    const file = logPath("bg2.log");
    beginBackgroundCapture({
      pid: 424_242,
      sessionId: "s-bg-kr",
      command: "sleep 5",
      cwd: workspace,
      logPath: file,
      initialOutput: "init\n",
      startedAtMs: 1,
    });
    appendBackgroundCapture(424_242, "chunk1\n");
    appendBackgroundCapture(424_242, "chunk2\n");
    await backgroundCapture(424_242)?.writeChain;
    expect(readFileSync(file, "utf8")).toBe("init\nchunk1\nchunk2\n");
  }, 60_000);

  test("outside-workspace spill skips honestly (resolves, no file)", async () => {
    expect(await startKernel()).toBe("trusted");
    const outside = path.join(tmpdir(), `hz-bg-out-${Date.now()}.log`);
    await appendBackgroundSpillGuarded(kernel!, workspace, outside, "x\n");
    expect(existsSync(outside)).toBe(false);
  }, 60_000);

  test("fs.write deny policy refuses guarded spill (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const file = logPath("bg3.log");
    await expect(writeBackgroundSpillGuarded(kernel!, workspace, file, "x\n")).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
  }, 60_000);
});
