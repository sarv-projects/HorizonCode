/**
 * codemode-materialize-kernel-route.test.ts — kernel-routed MCP
 * tools-as-files materialize under EffectHost-on (ruling 1397; closes
 * 1196 materialize OPEN via workspace-local root relocation).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  materializeMcpServerTree,
  materializeMcpServerTreeGuarded,
} from "../../src/tools/codemode-mcp-fs";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeMat = hasRustKernel ? describe : describe.skip;

const SPECS = [
  { name: "mcp__srv1__echo", description: "Echo back", parameters: { type: "object", properties: { text: { type: "string" } } } },
  { name: "mcp__srv1__ping", description: "Ping", parameters: { type: "object", properties: {} } },
] as never;

describeMat("codemode materialize kernel route (ruling 1397)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-mat-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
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

  test("guarded materialize lands tool files + index; sync still refuses", async () => {
    const root = path.join(workspaceStateDir(workspace), "codemode-mcp", "run-1");
    expect(() => materializeMcpServerTree(root, SPECS)).toThrow(/ambient Bun write blocked/);
    expect(await startKernel()).toBe("trusted");
    const result = await materializeMcpServerTreeGuarded(kernel!, workspace, root, SPECS);
    expect(result.fileCount).toBe(2);
    expect(result.manifest).toEqual(["servers/srv1/echo.ts", "servers/srv1/ping.ts"]);
    expect(existsSync(path.join(root, "servers", "srv1", "echo.ts"))).toBe(true);
    expect(readFileSync(path.join(root, "servers", "index.ts"), "utf8")).toContain("MCP_TOOL_MANIFEST");
  }, 60_000);

  test("fs.write deny policy refuses guarded materialize", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const root = path.join(workspaceStateDir(workspace), "codemode-mcp", "run-deny");
    await expect(materializeMcpServerTreeGuarded(kernel!, workspace, root, SPECS)).rejects.toThrow();
  }, 60_000);
});
