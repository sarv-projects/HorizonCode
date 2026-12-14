/**
 * Rulings 990/991/992 — under EffectHost ambient MCP spawn refuse + EXTENDED=1,
 * McpManager registers tool schemas via kernel listOnly without ambient Bun spawn,
 * registry execute uses the kernel oneshot caller, and refreshKernelListed re-lists.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ApprovalRequest, GuardAction, GuardDecision, ToolContext } from "../../src/contracts";
import { tryKernelMcpInvokeRoute } from "../../src/core/effect-kernel-mutation-route";
import { KernelClient } from "../../src/core/kernel";
import {
  McpManager,
  mcpLivePushSubscribeIsSupported,
  resolveListChangedPollMs,
  resolveListChangedPushWake,
  shouldRefreshKernelTools,
  type McpManagerHooks,
} from "../../src/core/mcp";
import { clearMcpTools, getMcpTool, mcpToolName, mcpToolSpecs } from "../../src/core/mcp/registry";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv } from "./helpers";

const echoFixture = path.resolve(import.meta.dir, "../fixtures/mcp-echo-server.ts");
const listChangedFixture = path.resolve(import.meta.dir, "../fixtures/mcp-list-changed-server.ts");
const listChangedAsyncFixture = path.resolve(
  import.meta.dir,
  "../fixtures/mcp-list-changed-async-server.ts",
);
const listChangedResourcesAsyncFixture = path.resolve(
  import.meta.dir,
  "../fixtures/mcp-list-changed-resources-async-server.ts",
);
const listChangedPromptsAsyncFixture = path.resolve(
  import.meta.dir,
  "../fixtures/mcp-list-changed-prompts-async-server.ts",
);
/** Fresh cargo debug build required for list_changed drain (998 and 1074) before pin refresh. */
const debugKernelPath = path.resolve(import.meta.dir, "../../../kernel/target/debug/hz-kernel" + (process.platform === "win32" ? ".exe" : ""));
const hasDebugKernel = existsSync(debugKernelPath);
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
        expect(report[0]?.reason).toContain("list_changed polled on invoke+interval");
        expect(report[0]?.reason).toContain("push not live");
        expect(report[0]?.tools).toBeGreaterThan(0);
        // Ruling 1153: kernel list register stamps report listKind=tools.
        expect(report[0]?.listKind).toBe("tools");
        expect(manager.pids()).toEqual([]);
        expect(mcpToolSpecs().length).toBe(report[0]?.tools ?? 0);
        expect(getMcpTool(mcpToolName("echo", "echo"))).toBeDefined();
        expect(guards.some((g) => g.kind === "spawn")).toBe(true);
        expect(
          notices.some(
            (n) => n.includes("kernel-listed") && n.includes("list_changed polled on invoke+interval"),
          ),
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

        // 992/998: oneshot re-list refresh (still no ambient child; push not live).
        expect(await manager.refreshKernelListed("echo")).toBe(true);
        expect(manager.report()[0]?.reason).toContain("list_changed polled on invoke+interval");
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

  test.skipIf(!hasDebugKernel)(
    "list_changed drain on invoke auto-refreshes schemas without ambient Bun (998)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-mgr-lc-"));
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: debugKernelPath,
        HZ_KERNEL_PIN: "off",
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: { HZ_KERNEL_BIN: debugKernelPath, HZ_KERNEL_PIN: "off" },
      });
      const notices: string[] = [];
      const hooks: McpManagerHooks = {
        workspace,
        sessionId: "s-mcp-mgr-lc",
        kernel,
        guard: async () => ({ decision: "allow" }) satisfies GuardDecision,
        approve: async () => true,
        onNotice: (message) => notices.push(message),
      };
      const manager = new McpManager();
      try {
        expect(await kernel.start()).toBe("trusted");
        await manager.start(
          {
            servers: [{ id: "lc", command: process.execPath, args: [listChangedFixture] }],
            rejected: [],
          },
          hooks,
        );
        expect(manager.report()[0]?.tools).toBe(1);
        expect(getMcpTool(mcpToolName("lc", "ping"))).toBeDefined();
        expect(getMcpTool(mcpToolName("lc", "extra"))).toBeUndefined();

        const tool = getMcpTool(mcpToolName("lc", "ping"));
        const ctx: ToolContext = {
          cwd: workspace,
          workspace,
          sessionId: "s-mcp-mgr-lc",
          signal: new AbortController().signal,
          guard: async () => ({ decision: "allow" }),
          approve: async () => true,
          receipt: async (rec) =>
            ({
              id: "r-mcp-lc",
              ...rec,
              createdAt: new Date().toISOString(),
            }) as never,
        };
        const executed = await tool!.execute({ text: "lc-ok" }, ctx);
        if (!executed.ok) {
          throw new Error(`ping execute failed: ${executed.error ?? executed.output}`);
        }
        expect(executed.output).toContain("lc-ok");
        expect(manager.pids()).toEqual([]);
        expect(getMcpTool(mcpToolName("lc", "extra"))).toBeDefined();
        expect(manager.report()[0]?.tools).toBe(2);
        expect(
          notices.some((n) => n.includes("schemas refreshed after kernel list_changed drain")),
        ).toBe(true);
      } finally {
        await manager.stop();
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  // Ruling 1354: win32 async drain is a stub (cfg(not(unix)) in
  // mcp_session_drain_notifications; overlapped-pipe drain OPEN, cf.
  // ruling 1332). Linux lane covers poll/wake generation advance.
  test.skipIf(!hasDebugKernel || process.platform === "win32")(
    "list_changed drainOnly poll auto-refreshes schemas without ambient Bun (1074)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-mgr-drain-"));
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: debugKernelPath,
        HZ_KERNEL_PIN: "off",
        HZ_MCP_LIST_CHANGED_POLL_MS: "0",
        // Exclusive drainOnly poll evidence: disable idle wake (**1105**).
        HZ_MCP_LIST_CHANGED_WAKE: "0",
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: { HZ_KERNEL_BIN: debugKernelPath, HZ_KERNEL_PIN: "off" },
      });
      const notices: string[] = [];
      const hooks: McpManagerHooks = {
        workspace,
        sessionId: "s-mcp-mgr-drain",
        kernel,
        guard: async () => ({ decision: "allow" }) satisfies GuardDecision,
        approve: async () => true,
        onNotice: (message) => notices.push(message),
      };
      // Disable automatic interval + push-wake; drive pollKernelListedListChanged explicitly.
      const manager = new McpManager({ listChangedPollMs: 0, listChangedPushWake: false });
      try {
        expect(await kernel.start()).toBe("trusted");
        await manager.start(
          {
            servers: [{ id: "lc-async", command: process.execPath, args: [listChangedAsyncFixture] }],
            rejected: [],
          },
          hooks,
        );
        expect(manager.report()[0]?.tools).toBe(1);
        expect(getMcpTool(mcpToolName("lc-async", "ping"))).toBeDefined();
        expect(getMcpTool(mcpToolName("lc-async", "extra"))).toBeUndefined();

        // Fixture pushes list_changed ~40ms after initialized; wait then drain+refresh.
        await Bun.sleep(100);
        const refreshed = await manager.pollKernelListedListChanged();
        expect(refreshed).toBeGreaterThanOrEqual(1);
        expect(getMcpTool(mcpToolName("lc-async", "extra"))).toBeDefined();
        expect(manager.report()[0]?.tools).toBe(2);
        // Ruling 1102: report surfaces sticky generation after refresh.
        expect(manager.report()[0]?.listChangedGeneration).toBeGreaterThanOrEqual(1);
        // Ruling 1131: report surfaces drained list_changed family (tools fixture).
        expect(manager.report()[0]?.listChangedMethod).toBe("tools");
        expect(manager.pids()).toEqual([]);
        expect(
          notices.some((n) => n.includes("schemas refreshed after kernel list_changed drainOnly poll")),
        ).toBe(true);
        // Ruling 1100: sticky generation — idle second poll must not re-list.
        const idleRefresh = await manager.pollKernelListedListChanged();
        expect(idleRefresh).toBe(0);
      } finally {
        await manager.stop();
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  // Ruling 1354: win32 async drain is a stub (cfg(not(unix)) in
  // mcp_session_drain_notifications; overlapped-pipe drain OPEN, cf.
  // ruling 1332). Linux lane covers poll/wake generation advance.
  test.skipIf(!hasDebugKernel || process.platform === "win32")(
    "resources list_changed advances sticky gen without tools re-list (1132)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-mgr-res-"));
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: debugKernelPath,
        HZ_KERNEL_PIN: "off",
        HZ_MCP_LIST_CHANGED_POLL_MS: "0",
        HZ_MCP_LIST_CHANGED_WAKE: "0",
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: { HZ_KERNEL_BIN: debugKernelPath, HZ_KERNEL_PIN: "off" },
      });
      const notices: string[] = [];
      const hooks: McpManagerHooks = {
        workspace,
        sessionId: "s-mcp-mgr-res",
        kernel,
        guard: async () => ({ decision: "allow" }) satisfies GuardDecision,
        approve: async () => true,
        onNotice: (message) => notices.push(message),
      };
      const manager = new McpManager({ listChangedPollMs: 0, listChangedPushWake: false });
      try {
        expect(await kernel.start()).toBe("trusted");
        await manager.start(
          {
            servers: [
              {
                id: "lc-res",
                command: process.execPath,
                args: [listChangedResourcesAsyncFixture],
              },
            ],
            rejected: [],
          },
          hooks,
        );
        expect(manager.report()[0]?.tools).toBe(1);
        expect(getMcpTool(mcpToolName("lc-res", "ping"))).toBeDefined();

        await Bun.sleep(350);
        const handled = await manager.pollKernelListedListChanged();
        expect(handled).toBeGreaterThanOrEqual(1);
        expect(manager.report()[0]?.listChangedMethod).toBe("resources");
        expect(manager.report()[0]?.listChangedGeneration).toBeGreaterThanOrEqual(1);
        // Ruling 1148: report surfaces last listOnly catalog kind.
        expect(manager.report()[0]?.listKind).toBe("resources");
        // Ruling 1230: resources catalog retained on report (not subscribe).
        const retained = manager.report()[0]?.resources;
        expect(Array.isArray(retained)).toBe(true);
        expect((retained?.length ?? 0) >= 1).toBe(true);
        expect(retained?.[0]?.uri ?? "").toContain("hz://lc-res/gen/");
        expect(retained?.[0]?.name ?? "").toContain("resource-gen-");
        // Ruling 1239/1246/1250: report stamps subscribe unsupported; API refuses;
        // live push subscribe pin is always false.
        expect(mcpLivePushSubscribeIsSupported()).toBe(false);
        expect(manager.report()[0]?.resourcesSubscribe).toBe("unsupported");
        expect(manager.report()[0]?.toolsSubscribe).toBe("unsupported");
        const sub = manager.subscribeResource("lc-res", retained?.[0]?.uri ?? "hz://x");
        expect(sub.ok).toBe(false);
        expect(sub.error).toContain("1239");
        expect(sub.error).toContain("catalog retention");
        const toolsSub = manager.subscribeTools("lc-res");
        expect(toolsSub.ok).toBe(false);
        expect(toolsSub.error).toContain("1246");
        // Still exactly one tool — resources list_changed must not tools/list.
        expect(manager.report()[0]?.tools).toBe(1);
        expect(
          notices.some((n) => n.includes("list_changed resources") && n.includes("no tools re-list")),
        ).toBe(true);
        // Ruling 1135/1230: kind-aware resources/list notice + catalog retained.
        expect(
          notices.some(
            (n) => n.includes("resources/list →") && (n.includes("1135") || n.includes("1230")),
          ),
        ).toBe(true);
        // Ruling 1140: Bun mcp.invoke route surfaces listKind from kernel.
        const listed = await tryKernelMcpInvokeRoute(
          kernel,
          workspace,
          `eff-listkind-${Date.now().toString(36)}`,
          {
            serverId: "lc-res",
            toolName: "*list*",
            listOnly: true,
            listKind: "resources",
            persist: true,
          },
          { sessionId: "s-mcp-mgr-res", admittedByLoop: true },
        );
        expect(listed?.listKind).toBe("resources");
        expect(listed?.result.output).toContain("listKind=resources");
        expect(
          notices.some((n) => n.includes("schemas refreshed after kernel list_changed drainOnly poll")),
        ).toBe(false);
      } finally {
        await manager.stop();
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  // Ruling 1354: win32 async drain is a stub (cfg(not(unix)) in
  // mcp_session_drain_notifications; overlapped-pipe drain OPEN, cf.
  // ruling 1332). Linux lane covers poll/wake generation advance.
  test.skipIf(!hasDebugKernel || process.platform === "win32")(
    "prompts list_changed advances sticky gen + prompts/list notice (1137)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-mgr-prompts-"));
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: debugKernelPath,
        HZ_KERNEL_PIN: "off",
        HZ_MCP_LIST_CHANGED_POLL_MS: "0",
        HZ_MCP_LIST_CHANGED_WAKE: "0",
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: { HZ_KERNEL_BIN: debugKernelPath, HZ_KERNEL_PIN: "off" },
      });
      const notices: string[] = [];
      const hooks: McpManagerHooks = {
        workspace,
        sessionId: "s-mcp-mgr-prompts",
        kernel,
        guard: async () => ({ decision: "allow" }) satisfies GuardDecision,
        approve: async () => true,
        onNotice: (message) => notices.push(message),
      };
      const manager = new McpManager({ listChangedPollMs: 0, listChangedPushWake: false });
      try {
        expect(await kernel.start()).toBe("trusted");
        await manager.start(
          {
            servers: [
              {
                id: "lc-prompts",
                command: process.execPath,
                args: [listChangedPromptsAsyncFixture],
              },
            ],
            rejected: [],
          },
          hooks,
        );
        expect(manager.report()[0]?.tools).toBe(1);
        await Bun.sleep(350);
        const handled = await manager.pollKernelListedListChanged();
        expect(handled).toBeGreaterThanOrEqual(1);
        expect(manager.report()[0]?.listChangedMethod).toBe("prompts");
        expect(manager.report()[0]?.listChangedGeneration).toBeGreaterThanOrEqual(1);
        // Ruling 1152: report listKind prompts parity with resources (**1148**).
        expect(manager.report()[0]?.listKind).toBe("prompts");
        // Ruling 1230: prompts catalog retained on report.
        const retainedPrompts = manager.report()[0]?.prompts;
        expect(Array.isArray(retainedPrompts)).toBe(true);
        expect((retainedPrompts?.length ?? 0) >= 1).toBe(true);
        expect(retainedPrompts?.[0]?.name ?? "").toContain("prompt-gen-");
        // Ruling 1240: prompts subscribe honesty refuse + report stamp.
        expect(manager.report()[0]?.promptsSubscribe).toBe("unsupported");
        const sub = manager.subscribePrompt("lc-prompts", retainedPrompts?.[0]?.name ?? "x");
        expect(sub.ok).toBe(false);
        expect(sub.error).toContain("1240");
        expect(manager.report()[0]?.tools).toBe(1);
        expect(
          notices.some((n) => n.includes("list_changed prompts") && n.includes("no tools re-list")),
        ).toBe(true);
        expect(
          notices.some(
            (n) => n.includes("prompts/list →") && (n.includes("1135") || n.includes("1230")),
          ),
        ).toBe(true);
      } finally {
        await manager.stop();
        await kernel.close();
        restoreEnv(snap);
      }
    },
    120_000,
  );

  // Ruling 1354: win32 async drain is a stub (cfg(not(unix)) in
  // mcp_session_drain_notifications; overlapped-pipe drain OPEN, cf.
  // ruling 1332). Linux lane covers poll/wake generation advance.
  test.skipIf(!hasDebugKernel || process.platform === "win32")(
    "list_changed push-wake refreshes schemas without interval poll (1105)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-mgr-push-"));
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: debugKernelPath,
        HZ_KERNEL_PIN: "off",
        HZ_MCP_LIST_CHANGED_POLL_MS: "0",
        HZ_MCP_LIST_CHANGED_PUSH_WAKE: "1",
        // Idle wake thread must run so stamp files appear without Bun drainOnly.
        HZ_MCP_LIST_CHANGED_WAKE: "1",
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: {
          HZ_KERNEL_BIN: debugKernelPath,
          HZ_KERNEL_PIN: "off",
          HZ_MCP_LIST_CHANGED_WAKE: "1",
        },
      });
      const notices: string[] = [];
      const hooks: McpManagerHooks = {
        workspace,
        sessionId: "s-mcp-mgr-push",
        kernel,
        guard: async () => ({ decision: "allow" }) satisfies GuardDecision,
        approve: async () => true,
        onNotice: (message) => notices.push(message),
      };
      // Poll disabled; push-wake must drive refresh from kernel stamp watch.
      const manager = new McpManager({ listChangedPollMs: 0, listChangedPushWake: true });
      try {
        expect(await kernel.start()).toBe("trusted");
        await manager.start(
          {
            servers: [{ id: "lc-async", command: process.execPath, args: [listChangedAsyncFixture] }],
            rejected: [],
          },
          hooks,
        );
        expect(manager.report()[0]?.tools).toBe(1);
        expect(getMcpTool(mcpToolName("lc-async", "extra"))).toBeUndefined();

        // Fixture pushes list_changed ~40ms after initialized; wake thread stamps gen.
        let sawExtra = false;
        for (let i = 0; i < 40; i += 1) {
          await Bun.sleep(50);
          if (getMcpTool(mcpToolName("lc-async", "extra")) !== undefined) {
            sawExtra = true;
            break;
          }
        }
        expect(sawExtra).toBe(true);
        expect(manager.report()[0]?.tools).toBe(2);
        expect(manager.report()[0]?.listChangedGeneration).toBeGreaterThanOrEqual(1);
        expect(manager.pids()).toEqual([]);
        expect(notices.some((n) => n.includes("list_changed push-wake"))).toBe(true);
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

describe("shouldRefreshKernelTools (ruling 1132)", () => {
  test("tools or absent refresh; resources/prompts skip", () => {
    expect(shouldRefreshKernelTools(undefined)).toBe(true);
    expect(shouldRefreshKernelTools("tools")).toBe(true);
    expect(shouldRefreshKernelTools("resources")).toBe(false);
    expect(shouldRefreshKernelTools("prompts")).toBe(false);
  });
});

describe("resolveListChangedPollMs (ruling 1095/1096)", () => {
  test("EffectHost-on defaults 500ms when env unset; explicit values win", () => {
    const snap = snapshotEnv();
    try {
      setEnv({ HZ_EFFECT_HOST_KERNEL: "default" });
      delete process.env.HZ_MCP_LIST_CHANGED_POLL_MS;
      expect(resolveListChangedPollMs({})).toBe(500);
      setEnv({ HZ_MCP_LIST_CHANGED_POLL_MS: "0" });
      expect(resolveListChangedPollMs({})).toBe(0);
      setEnv({ HZ_MCP_LIST_CHANGED_POLL_MS: "1500" });
      expect(resolveListChangedPollMs({})).toBe(1500);
      setEnv({ HZ_EFFECT_HOST_KERNEL: "" });
      delete process.env.HZ_MCP_LIST_CHANGED_POLL_MS;
      expect(resolveListChangedPollMs({})).toBe(2_000);
      expect(resolveListChangedPollMs({ listChangedPollMs: 100 })).toBe(100);
    } finally {
      restoreEnv(snap);
    }
  });
});

describe("resolveListChangedPushWake (ruling 1105)", () => {
  test("EffectHost-on defaults true; explicit env/opts win", () => {
    const snap = snapshotEnv();
    try {
      setEnv({ HZ_EFFECT_HOST_KERNEL: "default" });
      delete process.env.HZ_MCP_LIST_CHANGED_PUSH_WAKE;
      expect(resolveListChangedPushWake({})).toBe(true);
      setEnv({ HZ_MCP_LIST_CHANGED_PUSH_WAKE: "0" });
      expect(resolveListChangedPushWake({})).toBe(false);
      setEnv({ HZ_MCP_LIST_CHANGED_PUSH_WAKE: "1" });
      expect(resolveListChangedPushWake({})).toBe(true);
      expect(resolveListChangedPushWake({ listChangedPushWake: false })).toBe(false);
      setEnv({ HZ_EFFECT_HOST_KERNEL: "" });
      delete process.env.HZ_MCP_LIST_CHANGED_PUSH_WAKE;
      expect(resolveListChangedPushWake({})).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
