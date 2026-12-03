/**
 * Ruling 982 / **984** — product can call kernel hook.exec under EXTENDED=1
 * (optional stdin for hooks.json JSON-line). Ambient Bun stays suppressed (**976**).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { tryKernelHookExecRoute } from "../../src/core/effect-kernel-mutation-route";
import { KernelClient } from "../../src/core/kernel";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("tryKernelHookExecRoute (ruling 982)", () => {
  test("unset EXTENDED skips without calling the kernel", async () => {
    const snap = snapshotEnv();
    try {
      setEnv({ HZ_EFFECT_HOST_KERNEL_EXTENDED: undefined });
      delete process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED;
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-hook-skip-"));
      dirs.push(workspace);
      const kernel = new KernelClient({ workspace, stateDir: path.join(workspace, ".hzcode", "kernel") });
      expect(
        await tryKernelHookExecRoute(kernel, workspace, "hook-skip", {
          argv: ["echo", "no-ext"],
          point: "preTool",
          index: 0,
        }),
      ).toBeUndefined();
    } finally {
      restoreEnv(snap);
    }
  });

  test.skipIf(!hasRustKernel)("EXTENDED=1 at kernel start routes echo via hook.exec", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-hook-exec-"));
    dirs.push(workspace);
    // Kernel reads EXTENDED from its process env at execute time — set before start.
    setEnv({ HZ_EFFECT_HOST_KERNEL_EXTENDED: "1", HZ_KERNEL_BIN: rustKernelPath });
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspace, ".hzcode", "kernel"),
      pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
    });
    try {
      expect(await kernel.start()).toBe("trusted");
      const routed = await tryKernelHookExecRoute(
        kernel,
        workspace,
        "hook-echo",
        {
          argv: ["echo", "hook-ok"],
          point: "preTool",
          index: 0,
        },
        { sessionId: "s-hook-exec", admittedByLoop: true },
      );
      expect(routed).toBeDefined();
      expect(routed?.result.ok).toBe(true);
      expect(routed?.result.output).toContain("hook-ok");
      expect(routed?.issuedLease?.kind).toBe("shell.exec");
    } finally {
      await kernel.close();
      restoreEnv(snap);
    }
  }, 120_000);

  test.skipIf(!hasRustKernel)("EXTENDED=1 routes cat with stdin JSON-line", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-hook-stdin-"));
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL_EXTENDED: "1", HZ_KERNEL_BIN: rustKernelPath });
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspace, ".hzcode", "kernel"),
      pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
    });
    try {
      expect(await kernel.start()).toBe("trusted");
      const routed = await tryKernelHookExecRoute(
        kernel,
        workspace,
        "hook-stdin",
        {
          argv: ["cat"],
          point: "preTool",
          index: 0,
          stdin: '{"decision":"allow"}\n',
        },
        { sessionId: "s-hook-stdin", admittedByLoop: true },
      );
      expect(routed).toBeDefined();
      expect(routed?.result.ok).toBe(true);
      expect(routed?.result.output).toContain('"decision":"allow"');
    } finally {
      await kernel.close();
      restoreEnv(snap);
    }
  }, 120_000);
});
