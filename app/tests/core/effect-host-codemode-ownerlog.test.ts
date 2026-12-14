/**
 * Ruling 1224 — code_mode OwnerLog framed IPC under EffectHost-on + EXTENDED
 * + trusted KernelClient (product path from **1223**).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ToolContext } from "../../src/contracts";
import { KernelClient } from "../../src/core/kernel";
import { codemodeTool } from "../../src/tools/codemode";
import { hasRustKernel, restoreEnv, setEnv, snapshotEnv } from "./helpers";

const debugKernelPath = path.resolve(import.meta.dir, "../../../kernel/target/debug/hz-kernel" + (process.platform === "win32" ? ".exe" : ""));
const debugSandboxPath = path.resolve(
  import.meta.dir,
  "../../../kernel/target/debug/hz-sandbox-exec",
);
const hasDebugKernel = existsSync(debugKernelPath);
const hasDebugSandbox = existsSync(debugSandboxPath);
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("code_mode OwnerLog framed E2E (ruling 1224)", () => {
  test.skipIf(!hasDebugKernel && !hasRustKernel)(
    "EffectHost-on + EXTENDED runs code_mode via process.spawn OwnerLog",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-cm-ownerlog-"));
      dirs.push(workspace);
      // Prefer real hz-sandbox-exec (**1229** readSync stdin under Landlock).
      // Fall back to a passthrough shim when the debug helper is absent.
      let sandboxBin = hasDebugSandbox ? debugSandboxPath : "";
      if (sandboxBin === "") {
        const shimDir = mkdtempSync(path.join(tmpdir(), "hz-cm-ol-shim-"));
        dirs.push(shimDir);
        sandboxBin = path.join(shimDir, "hz-sandbox-exec");
        await Bun.write(
          sandboxBin,
          "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$@\"\n",
        );
        await Bun.$`chmod +x ${sandboxBin}`;
      }
      const bin = hasDebugKernel ? debugKernelPath : undefined;
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_CODEMODE_EFFECT_HOST: "1",
        HZ_SANDBOX_EXEC_BIN: sandboxBin,
        HZ_SANDBOX_CHILD_NET: "off",
        ...(bin ? { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } : {}),
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        ...(bin
          ? {
              pinEnv: {
                HZ_KERNEL_BIN: bin,
                HZ_KERNEL_PIN: "off",
                HZ_SANDBOX_EXEC_BIN: sandboxBin,
              },
            }
          : {}),
      });
      try {
        expect(await kernel.start()).toBe("trusted");
        const ctx: ToolContext = {
          cwd: workspace,
          workspace,
          sessionId: `codemode-ownerlog-${Date.now().toString(36)}`,
          signal: new AbortController().signal,
          kernel,
          guard: async () => ({ decision: "allow" }),
          approve: async () => true,
          receipt: async (rec) => ({
            action: rec.action,
            tool: rec.tool,
            argsDigest: rec.argsDigest,
            resultDigest: rec.resultDigest,
            id: "r-1",
            seq: 1,
            ts: new Date().toISOString(),
            prevHash: null,
            hash: "test-hash",
          }),
        };
        const result = await codemodeTool.execute(
          { code: "return 42;", timeout_ms: 20_000 },
          ctx,
        );
        expect(result.ok).toBe(true);
        expect(result.output).toContain("42");
        expect(result.error).toBeUndefined();
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  test.skipIf(!hasDebugKernel || !hasDebugSandbox)(
    "OwnerLog code_mode under real Landlock hz-sandbox-exec (ruling 1229)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-cm-ownerlog-ll-"));
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_CODEMODE_EFFECT_HOST: "1",
        HZ_KERNEL_BIN: debugKernelPath,
        HZ_KERNEL_PIN: "off",
        HZ_SANDBOX_EXEC_BIN: debugSandboxPath,
        HZ_SANDBOX_CHILD_NET: "off",
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: {
          HZ_KERNEL_BIN: debugKernelPath,
          HZ_KERNEL_PIN: "off",
          HZ_SANDBOX_EXEC_BIN: debugSandboxPath,
        },
      });
      try {
        expect(await kernel.start()).toBe("trusted");
        const ctx: ToolContext = {
          cwd: workspace,
          workspace,
          sessionId: `codemode-ownerlog-ll-${Date.now().toString(36)}`,
          signal: new AbortController().signal,
          kernel,
          guard: async () => ({ decision: "allow" }),
          approve: async () => true,
          receipt: async (rec) => ({
            action: rec.action,
            tool: rec.tool,
            argsDigest: rec.argsDigest,
            resultDigest: rec.resultDigest,
            id: "r-1",
            seq: 1,
            ts: new Date().toISOString(),
            prevHash: null,
            hash: "test-hash",
          }),
        };
        const result = await codemodeTool.execute(
          { code: "return 99;", timeout_ms: 20_000 },
          ctx,
        );
        expect(result.ok).toBe(true);
        expect(result.output).toContain("99");
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  test("EffectHost-on without KernelClient refuses ambient Bun code_mode", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-cm-ownerlog-refuse-"));
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
      HZ_CODEMODE_EFFECT_HOST: "1",
    });
    try {
      const ctx: ToolContext = {
        cwd: workspace,
        workspace,
        sessionId: "codemode-ownerlog-refuse",
        signal: new AbortController().signal,
        // Sandbox-only stub — not a KernelClient (no executeEffect).
        kernel: {
          mode: "trusted",
          sandboxReport: async () => ({
            status: "report",
            mode: "workspace-write",
            completeness: "partial",
            backend: "hz-sandbox-exec",
            dimensions: [
              { dimension: "process", guarantee: "enforced", backend: "seccomp", residual: "" },
            ],
          }),
        },
        guard: async () => ({ decision: "allow" }),
        approve: async () => true,
        receipt: async (rec) => ({
          action: rec.action,
          tool: rec.tool,
          argsDigest: rec.argsDigest,
          resultDigest: rec.resultDigest,
          id: "r-1",
          seq: 1,
          ts: new Date().toISOString(),
          prevHash: null,
          hash: "test-hash",
        }),
      };
      // Provide a fake sandbox canary via HZ_SANDBOX_EXEC_BIN passthrough shim.
      const shimDir = mkdtempSync(path.join(tmpdir(), "hz-cm-shim-"));
      dirs.push(shimDir);
      const shim = path.join(shimDir, "hz-sandbox-exec");
      await Bun.write(shim, "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$@\"\n");
      await Bun.$`chmod +x ${shim}`;
      setEnv({ HZ_SANDBOX_EXEC_BIN: shim, HZ_SANDBOX_CHILD_NET: "off" });

      const result = await codemodeTool.execute({ code: "return 1;", timeout_ms: 8_000 }, ctx);
      expect(result.ok).toBe(false);
      expect(result.output + (result.error ?? "")).toMatch(/OwnerLog|KernelClient|no ambient Bun/i);
    } finally {
      restoreEnv(snap);
    }
  });
});
