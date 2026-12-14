/**
 * Ruling 1106 — EXTENDED preview.start OwnerLog (detached) + status/stop registry carve.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { tryKernelPreviewStartRoute, tryKernelPreviewStopRoute } from "../../src/core/effect-kernel-mutation-route";
import { previewTool, registerKernelPreview, stopAllPreviews } from "../../src/tools/preview";
import type { ToolContext } from "../../src/contracts";
import { hasRustKernel, restoreEnv, setEnv, snapshotEnv } from "./helpers";

const debugKernelPath = path.resolve(import.meta.dir, "../../../kernel/target/debug/hz-kernel" + (process.platform === "win32" ? ".exe" : ""));
const hasDebugKernel = existsSync(debugKernelPath);
const dirs: string[] = [];

afterEach(async () => {
  await stopAllPreviews();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("preview.start OwnerLog route (ruling 1106)", () => {
  test.skipIf(!hasDebugKernel && !hasRustKernel)(
    "EXTENDED preview.start returns pid/log; stop clears session",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-preview-route-"));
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
        const started = await tryKernelPreviewStartRoute(
          kernel,
          workspace,
          `eff-preview-${Date.now().toString(36)}`,
          { command: "printf 'http://127.0.0.1:4123\\n'; sleep 30" },
          { sessionId: "s-preview", admittedByLoop: true },
        );
        expect(started).toBeDefined();
        expect(started!.result.ok).toBe(true);
        expect(started!.pid).toBeGreaterThan(0);
        expect(started!.previewId.length).toBeGreaterThan(0);
        expect(existsSync(started!.logPath)).toBe(true);

        registerKernelPreview({
          id: started!.previewId,
          pid: started!.pid,
          cmd: started!.command,
          cwd: workspace,
          sessionId: "s-preview",
          logPath: started!.logPath,
        });

        let sawUrl = false;
        for (let i = 0; i < 40; i += 1) {
          await Bun.sleep(50);
          const body = await Bun.file(started!.logPath).text().catch(() => "");
          if (body.includes("http://127.0.0.1:4123")) {
            sawUrl = true;
            break;
          }
        }
        expect(sawUrl).toBe(true);

        const stopped = await tryKernelPreviewStopRoute(
          kernel,
          workspace,
          `eff-preview-stop-${Date.now().toString(36)}`,
          started!.previewId,
          { sessionId: "s-preview", admittedByLoop: true },
        );
        expect(stopped?.result.ok).toBe(true);

        // Ruling 1147: tool-path preview.start routes via kernel OwnerLog.
        const ctx = {
          sessionId: "s-preview-tool",
          workspace,
          cwd: workspace,
          kernel,
          signal: new AbortController().signal,
          guard: async () => ({ decision: "allow" as const }),
          approve: async () => true,
        } as unknown as ToolContext;
        const toolStarted = await previewTool.execute(
          {
            action: "start",
            command: "printf 'http://127.0.0.1:4124\\n'; sleep 30",
          },
          ctx,
        );
        expect(toolStarted.ok).toBe(true);
        expect(toolStarted.output).toMatch(/id\s+\S+/);
        const idMatch = /id\s+(\S+)/.exec(toolStarted.output);
        expect(idMatch).not.toBeNull();
        const toolStop = await previewTool.execute({ action: "stop", id: idMatch![1]! }, ctx);
        expect(toolStop.ok).toBe(true);

        // Ruling 1154: EffectHost-on + EXTENDED + KernelClient refuses ambient Bun preview.start.
        const refusingKernel = {
          mode: "trusted",
          makeLease: async () => ({ leaseId: "lease-refuse", expiry: Date.now() + 60_000 }),
          executeEffect: async () => {
            throw new Error("forced kernel preview.start miss");
          },
          sandboxReport: async () => ({ dimensions: {}, applied: false }),
        };
        const refuseCtx = {
          ...ctx,
          kernel: refusingKernel,
        } as unknown as ToolContext;
        const refused = await previewTool.execute(
          { action: "start", command: "printf 'http://127.0.0.1:9\\n'; sleep 30" },
          refuseCtx,
        );
        expect(refused.ok).toBe(false);
        expect(refused.error ?? refused.output ?? "").toMatch(/no ambient Bun fallback|refused|forced kernel/i);

        // Ruling 1155: EffectHost-on without KernelClient refuses ambient Bun preview.start.
        const noKernelCtx = {
          sessionId: "s-preview-tool",
          workspace,
          cwd: workspace,
          signal: new AbortController().signal,
          guard: async () => ({ decision: "allow" as const }),
          approve: async () => true,
        } as unknown as ToolContext;
        const noKernel = await previewTool.execute(
          { action: "start", command: "printf 'http://127.0.0.1:9\\n'; sleep 30" },
          noKernelCtx,
        );
        expect(noKernel.ok).toBe(false);
        expect(noKernel.error ?? noKernel.output ?? "").toMatch(/KernelClient|no ambient Bun fallback/i);
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );
});
