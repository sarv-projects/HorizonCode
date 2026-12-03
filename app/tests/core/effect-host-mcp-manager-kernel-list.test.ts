/**
 * Rulings 990/991/992 — under EffectHost ambient MCP spawn refuse + EXTENDED=1,
 * McpManager registers tool schemas via kernel listOnly without ambient Bun spawn,
 * registry execute uses the kernel oneshot caller, and refreshKernelListed re-lists.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ApprovalRequest, GuardAction, GuardDecision, ToolContext } from "../../src/contracts";
import { KernelClient } from "../../src/core/kernel";
import { McpManager, type McpManagerHooks } from "../../src/core/mcp";
import { clearMcpTools, getMcpTool, mcpToolName, mcpToolSpecs } from "../../src/core/mcp/registry";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv } from "./helpers";

const echoFixture = path.resolve(import.meta.dir, "../fixtures/mcp-echo-server.ts");
const dirs: string[] = [];

afterEach(() => {
  clearMcpTools();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("McpManager kernel listOnly register (ruling 990)", () => {
  test.skipIf(!hasRustKernel)(
    "EXTENDED=1 + EffectHost-on registers schemas without ambient spawn",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-mgr-list-"));
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: rustKernelPath,
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
      });
      const notices: string[] = [];
      const guards: GuardAction[] = [];
      const hooks: McpManagerHooks = {
        workspace,
        sessionId: "s-mcp-mgr-list",
        kernel,
        guard: async (action) => {
          guards.push(action);
          return { decision: "allow" } satisfies GuardDecision;
        },
        approve: async (_req: ApprovalRequest) => true,
        onNotice: (message) => notices.push(message),
      };
      const manager = new McpManager();
      try {
        expect(await kernel.start()).toBe("trusted");
        await manager.start(
          {
            servers: [{ id: "echo", command: process.execPath, args: [echoFixture] }],
            rejected: [],
          },
          hooks,
        );
        const report = manager.report();
        expect(report).toHaveLength(1);
        expect(report[0]?.state).toBe("connected");
        expect(report[0]?.reason).toContain("kernel-listed");
        expect(report[0]?.reason).toContain("no list_changed push");
        expect(report[0]?.tools).toBeGreaterThan(0);
        expect(manager.pids()).toEqual([]);
        expect(mcpToolSpecs().length).toBe(report[0]?.tools ?? 0);
        expect(getMcpTool(mcpToolName("echo", "echo"))).toBeDefined();
        expect(guards.some((g) => g.kind === "spawn")).toBe(true);
        expect(
          notices.some((n) => n.includes("kernel-listed") && n.includes("list_changed push not live")),
        ).toBe(true);
        expect(notices.every((n) => !n.includes(" connected ("))).toBe(true);

        // 991: registry execute via kernel oneshot (no ambient child).
        const tool = getMcpTool(mcpToolName("echo", "echo"));
        expect(tool).toBeDefined();
        const ctx: ToolContext = {
          cwd: workspace,
          workspace,
          sessionId: "s-mcp-mgr-list",
          signal: new AbortController().signal,
          guard: async () => ({ decision: "allow" }),
          approve: async () => true,
          receipt: async (rec) =>
            ({
              id: "r-mcp-oneshot",
              ...rec,
              createdAt: new Date().toISOString(),
            }) as never,
        };
        const executed = await tool!.execute({ text: "oneshot-ok" }, ctx);
        expect(executed.ok).toBe(true);
        expect(executed.output).toContain("oneshot-ok");
        // 996: second call reuses the persisted kernel MCP session (ambient pids stay empty).
        const executed2 = await tool!.execute({ text: "reuse-ok" }, ctx);
        expect(executed2.ok).toBe(true);
        expect(executed2.output).toContain("reuse-ok");
        expect(manager.pids()).toEqual([]);

        // 992: oneshot re-list refresh (still no ambient child / no list_changed).
        expect(await manager.refreshKernelListed("echo")).toBe(true);
        expect(manager.report()[0]?.reason).toContain("no list_changed push");
        expect(getMcpTool(mcpToolName("echo", "echo"))).toBeDefined();
        expect(manager.pids()).toEqual([]);
      } finally {
        await manager.stop();
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  test("without EXTENDED, EffectHost spawn refuse leaves tools unregistered", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-mgr-refuse-"));
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_KERNEL_EXTENDED: undefined,
    });
    const notices: string[] = [];
    const hooks: McpManagerHooks = {
      workspace,
      sessionId: "s-mcp-mgr-refuse",
      guard: async () => ({ decision: "allow" }),
      approve: async () => true,
      onNotice: (message) => notices.push(message),
    };
    const manager = new McpManager();
    try {
      await manager.start(
        {
          servers: [{ id: "echo", command: process.execPath, args: [echoFixture] }],
          rejected: [],
        },
        hooks,
      );
      expect(manager.report()[0]?.state).toBe("failed");
      expect(mcpToolSpecs().length).toBe(0);
      expect(notices.some((n) => n.includes("not started"))).toBe(true);
    } finally {
      await manager.stop();
      restoreEnv(snap);
    }
  });
});
