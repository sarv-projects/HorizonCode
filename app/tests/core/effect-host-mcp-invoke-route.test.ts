/**
 * Rulings 983/986/988/989 — product kernel mcp.invoke under EXTENDED=1:
 * metadata-admit without command (983); stdio tools/call (986); env/cwd (988);
 * tools/list via listOnly (989). Ambient Bun MCP stay refused (**977**).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { tryKernelMcpInvokeRoute } from "../../src/core/effect-kernel-mutation-route";
import { KernelClient } from "../../src/core/kernel";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const echoFixture = path.resolve(import.meta.dir, "../fixtures/mcp-echo-server.ts");

describe("tryKernelMcpInvokeRoute (rulings 983/986)", () => {
  test("unset EXTENDED skips without calling the kernel", async () => {
    const snap = snapshotEnv();
    try {
      delete process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED;
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-skip-"));
      dirs.push(workspace);
      const kernel = new KernelClient({ workspace, stateDir: path.join(workspace, ".hzcode", "kernel") });
      expect(
        await tryKernelMcpInvokeRoute(kernel, workspace, "mcp-skip", {
          serverId: "echo",
          toolName: "ping",
        }),
      ).toBeUndefined();
    } finally {
      restoreEnv(snap);
    }
  });

  test.skipIf(!hasRustKernel)("EXTENDED=1 at kernel start metadata-admits mcp.invoke", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-meta-"));
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL_EXTENDED: "1", HZ_KERNEL_BIN: rustKernelPath });
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspace, ".hzcode", "kernel"),
      pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
    });
    try {
      expect(await kernel.start()).toBe("trusted");
      const routed = await tryKernelMcpInvokeRoute(
        kernel,
        workspace,
        "mcp-meta",
        {
          serverId: "echo",
          toolName: "ping",
          args: { n: 1 },
        },
        { sessionId: "s-mcp-meta", admittedByLoop: true },
      );
      expect(routed).toBeDefined();
      expect(routed?.result.ok).toBe(true);
      expect(routed?.result.output).toContain("metadata-admitted");
      expect(routed?.result.output).toContain("echo/ping");
      expect(routed?.issuedLease?.kind).toBe("mcp.invoke");
    } finally {
      await kernel.close();
      restoreEnv(snap);
    }
  }, 120_000);

  test.skipIf(!hasRustKernel)("EXTENDED=1 + command stdio-executes mcp.invoke echo fixture", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-stdio-"));
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL_EXTENDED: "1", HZ_KERNEL_BIN: rustKernelPath });
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspace, ".hzcode", "kernel"),
      pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
    });
    try {
      expect(await kernel.start()).toBe("trusted");
      const routed = await tryKernelMcpInvokeRoute(
        kernel,
        workspace,
        "mcp-stdio",
        {
          serverId: "echo",
          toolName: "echo",
          args: { text: "product-live-ok" },
          command: [process.execPath, echoFixture],
        },
        { sessionId: "s-mcp-stdio", admittedByLoop: true },
      );
      expect(routed).toBeDefined();
      expect(routed?.result.ok).toBe(true);
      expect(routed?.result.output).toContain("stdio-executed");
      expect(routed?.result.output).toContain("echo/echo");
      expect(routed?.issuedLease?.kind).toBe("mcp.invoke");
    } finally {
      await kernel.close();
      restoreEnv(snap);
    }
  }, 120_000);

  test.skipIf(!hasRustKernel)("EXTENDED=1 + env/cwd reach mcp.invoke child (988)", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-env-"));
    dirs.push(workspace);
    const nested = path.join(workspace, "nested");
    mkdirSync(nested, { recursive: true });
    const server = path.join(nested, "mcp-env-echo-server.js");
    const envFixture = path.resolve(import.meta.dir, "../fixtures/mcp-env-echo-server.js");
    copyFileSync(envFixture, server);
    setEnv({ HZ_EFFECT_HOST_KERNEL_EXTENDED: "1", HZ_KERNEL_BIN: rustKernelPath });
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspace, ".hzcode", "kernel"),
      pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
    });
    try {
      expect(await kernel.start()).toBe("trusted");
      const routed = await tryKernelMcpInvokeRoute(
        kernel,
        workspace,
        "mcp-env",
        {
          serverId: "env",
          toolName: "ping",
          args: {},
          command: [process.execPath, server],
          cwd: "nested",
          env: { HZ_MCP_MARK: "mark-ok" },
        },
        { sessionId: "s-mcp-env", admittedByLoop: true },
      );
      expect(routed).toBeDefined();
      expect(routed?.result.ok).toBe(true);
      expect(routed?.result.output).toContain("stdio-executed");
      expect(routed?.result.output).toContain("mark-ok");
      expect(routed?.result.output).toContain("nested");
    } finally {
      await kernel.close();
      restoreEnv(snap);
    }
  }, 120_000);

  test.skipIf(!hasRustKernel)("EXTENDED=1 + persist reuses mcp session (996)", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-persist-"));
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL_EXTENDED: "1", HZ_KERNEL_BIN: rustKernelPath });
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspace, ".hzcode", "kernel"),
      pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
    });
    const command = [process.execPath, echoFixture];
    try {
      expect(await kernel.start()).toBe("trusted");
      const listed = await tryKernelMcpInvokeRoute(
        kernel,
        workspace,
        "mcp-persist-list",
        {
          serverId: "echo-persist-ts",
          toolName: "*list*",
          listOnly: true,
          persist: true,
          command,
        },
        { sessionId: "s-mcp-persist", admittedByLoop: true },
      );
      expect(listed?.result.ok).toBe(true);
      expect(listed?.result.output).toContain("stdio-listed");
      expect(listed?.result.output).toContain("persisted");

      const called = await tryKernelMcpInvokeRoute(
        kernel,
        workspace,
        "mcp-persist-call",
        {
          serverId: "echo-persist-ts",
          toolName: "echo",
          args: { text: "reuse-ok" },
          command,
          persist: true,
        },
        { sessionId: "s-mcp-persist", admittedByLoop: true },
      );
      expect(called?.result.ok).toBe(true);
      expect(called?.result.output).toContain("stdio-executed");
      expect(called?.result.output).toContain("reused");
      expect(called?.result.output).toContain("reuse-ok");

      const gone = await tryKernelMcpInvokeRoute(
        kernel,
        workspace,
        "mcp-persist-disconnect",
        {
          serverId: "echo-persist-ts",
          toolName: "*disconnect*",
          disconnect: true,
        },
        { sessionId: "s-mcp-persist", admittedByLoop: true },
      );
      expect(gone?.result.ok).toBe(true);
      expect(gone?.result.output).toContain("stdio-disconnected");
    } finally {
      await kernel.close();
      restoreEnv(snap);
    }
  }, 120_000);

  test.skipIf(!hasRustKernel)("EXTENDED=1 + listOnly lists mcp tools (989)", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-list-"));
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL_EXTENDED: "1", HZ_KERNEL_BIN: rustKernelPath });
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspace, ".hzcode", "kernel"),
      pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
    });
    try {
      expect(await kernel.start()).toBe("trusted");
      const routed = await tryKernelMcpInvokeRoute(
        kernel,
        workspace,
        "mcp-list",
        {
          serverId: "echo",
          toolName: "*list*",
          listOnly: true,
          command: [process.execPath, echoFixture],
        },
        { sessionId: "s-mcp-list", admittedByLoop: true },
      );
      expect(routed).toBeDefined();
      expect(routed?.result.ok).toBe(true);
      expect(routed?.result.output).toContain("stdio-listed");
      expect(routed?.result.output).toContain("echo");
    } finally {
      await kernel.close();
      restoreEnv(snap);
    }
  }, 120_000);
});
