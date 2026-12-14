/**
 * Rulings 1218 / 1220 / 1223 — Bun tryKernelProcessSpawnRoute under EXTENDED
 * (kernel wait **1217**; detach/write/close **1220**; bun/node runner carve **1223**).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import {
  tryKernelProcessSpawnCloseRoute,
  tryKernelProcessSpawnReadRoute,
  tryKernelProcessSpawnRoute,
  tryKernelProcessSpawnWriteRoute,
  type KernelProcessSpawnDetachRouteOutcome,
} from "../../src/core/effect-kernel-mutation-route";
import { hasRustKernel, restoreEnv, setEnv, snapshotEnv } from "./helpers";

const debugKernelPath = path.resolve(import.meta.dir, "../../../kernel/target/debug/hz-kernel" + (process.platform === "win32" ? ".exe" : ""));
const hasDebugKernel = existsSync(debugKernelPath);
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("process.spawn OwnerLog route (ruling 1218)", () => {
  test("without EXTENDED, helper returns undefined", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-proc-spawn-off-"));
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_KERNEL_EXTENDED: undefined,
    });
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspace, ".hzcode", "kernel"),
    });
    try {
      const out = await tryKernelProcessSpawnRoute(kernel, workspace, "eff-off", {
        argv: ["printf", "x"],
      });
      expect(out).toBeUndefined();
    } finally {
      restoreEnv(snap);
    }
  });

  test.skipIf(!hasDebugKernel && !hasRustKernel)(
    "EXTENDED process.spawn route returns settled stdout",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-proc-spawn-on-"));
      dirs.push(workspace);
      const bin = hasDebugKernel ? debugKernelPath : undefined;
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        ...(bin ? { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } : {}),
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        ...(bin ? { pinEnv: { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } } : {}),
      });
      try {
        expect(await kernel.start()).toBe("trusted");
        const out = await tryKernelProcessSpawnRoute(
          kernel,
          workspace,
          `eff-proc-${Date.now().toString(36)}`,
          { argv: ["printf", "ok-1218"] },
          { sessionId: "s-proc", admittedByLoop: true },
        );
        expect(out).toBeDefined();
        expect(out!.result.ok).toBe(true);
        expect(out!.result.output).toContain("ok-1218");
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  test.skipIf(!hasDebugKernel && !hasRustKernel)(
    "EXTENDED process.spawn wait:false write/close (ruling 1220)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-proc-spawn-detach-"));
      dirs.push(workspace);
      const bin = hasDebugKernel ? debugKernelPath : undefined;
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        ...(bin ? { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } : {}),
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        ...(bin ? { pinEnv: { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } } : {}),
      });
      try {
        expect(await kernel.start()).toBe("trusted");
        const started = (await tryKernelProcessSpawnRoute(
          kernel,
          workspace,
          `eff-proc-detach-${Date.now().toString(36)}`,
          { argv: ["cat"], wait: false },
          { sessionId: "s-proc-detach", admittedByLoop: true },
        )) as KernelProcessSpawnDetachRouteOutcome | undefined;
        expect(started).toBeDefined();
        expect(started!.result.ok).toBe(true);
        expect(started!.spawnId.length).toBeGreaterThan(0);
        expect(started!.pid).toBeGreaterThan(0);
        expect(existsSync(started!.logPath)).toBe(true);

        const wrote = await tryKernelProcessSpawnWriteRoute(
          kernel,
          workspace,
          `eff-proc-write-${Date.now().toString(36)}`,
          { spawnId: started!.spawnId, input: "hello-1220\n" },
        );
        expect(wrote).toBeDefined();
        expect(wrote!.result.ok).toBe(true);

        let saw = false;
        for (let i = 0; i < 40; i += 1) {
          await Bun.sleep(50);
          const body = await Bun.file(started!.logPath).text().catch(() => "");
          if (body.includes("hello-1220")) {
            saw = true;
            break;
          }
        }
        expect(saw).toBe(true);

        const read = await tryKernelProcessSpawnReadRoute(
          kernel,
          workspace,
          `eff-proc-read-${Date.now().toString(36)}`,
          { spawnId: started!.spawnId, sinceOffset: 0 },
        );
        expect(read).toBeDefined();
        expect(read!.result.ok).toBe(true);
        expect(read!.result.output).toContain("hello-1220");
        expect(read!.nextOffset).toBeGreaterThan(0);

        const closed = await tryKernelProcessSpawnCloseRoute(
          kernel,
          workspace,
          `eff-proc-close-${Date.now().toString(36)}`,
          { spawnId: started!.spawnId },
        );
        expect(closed).toBeDefined();
        expect(closed!.result.ok).toBe(true);
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  test.skipIf(!hasDebugKernel && !hasRustKernel)(
    "EXTENDED process.spawn detach bun runner carve (ruling 1223)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-proc-spawn-bun-"));
      dirs.push(workspace);
      const script = path.join(workspace, "runner-1223.js");
      await Bun.write(script, "console.log('ok-1223-runner');\n");
      const bin = hasDebugKernel ? debugKernelPath : undefined;
      const sandboxBin = path.resolve(import.meta.dir, "../../../kernel/target/debug/hz-sandbox-exec");
      const useDebugSandbox = existsSync(sandboxBin);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        ...(bin ? { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } : {}),
        ...(useDebugSandbox ? { HZ_SANDBOX_EXEC_BIN: sandboxBin } : {}),
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        ...(bin
          ? {
              pinEnv: {
                HZ_KERNEL_BIN: bin,
                HZ_KERNEL_PIN: "off",
                ...(useDebugSandbox ? { HZ_SANDBOX_EXEC_BIN: sandboxBin } : {}),
              },
            }
          : {}),
      });
      try {
        expect(await kernel.start()).toBe("trusted");
        const bunBin = process.execPath || "bun";
        const bunRo =
          bunBin.includes("/") || bunBin.includes("\\") ? path.dirname(bunBin) : undefined;
        const started = (await tryKernelProcessSpawnRoute(
          kernel,
          workspace,
          `eff-proc-bun-${Date.now().toString(36)}`,
          {
            argv: [bunBin, "run", script],
            wait: false,
            env: {
              HZ_CODEMODE_FRAME_KEY: "a".repeat(64),
              ...(bunRo ? { HZ_SANDBOX_FS_RO_PATHS: bunRo } : {}),
            },
          },
          { sessionId: "s-proc-bun", admittedByLoop: true },
        )) as KernelProcessSpawnDetachRouteOutcome | undefined;
        expect(started).toBeDefined();
        expect(started!.result.ok).toBe(true);
        expect(started!.spawnId.length).toBeGreaterThan(0);

        let saw = false;
        for (let i = 0; i < 40; i += 1) {
          await Bun.sleep(50);
          const read = await tryKernelProcessSpawnReadRoute(
            kernel,
            workspace,
            `eff-proc-bun-read-${Date.now().toString(36)}`,
            { spawnId: started!.spawnId, sinceOffset: 0 },
          );
          if (read?.result.ok === true && read.result.output.includes("ok-1223-runner")) {
            saw = true;
            break;
          }
        }
        expect(saw).toBe(true);

        const closed = await tryKernelProcessSpawnCloseRoute(
          kernel,
          workspace,
          `eff-proc-bun-close-${Date.now().toString(36)}`,
          { spawnId: started!.spawnId },
        );
        expect(closed).toBeDefined();
        expect(closed!.result.ok).toBe(true);
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );
});
