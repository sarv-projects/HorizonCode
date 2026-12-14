/**
 * request-dump-kernel-route.test.ts — kernel-routed provider request
 * dumps under EffectHost-on (ruling 1368; closes the 1181 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  clearRequestDumpRouteForTests,
  maybeDumpProviderRequest,
  setRequestDumpRoute,
} from "../../src/core/providers/request-dump";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeDump = hasRustKernel ? describe : describe.skip;

describeDump("request dump kernel route (ruling 1368)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let dumpFile = "";

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-dump-kr-"));
    dumpFile = path.join(workspaceStateDir(workspace), "request-dump.ndjson");
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HZ_DEBUG_REQUESTS: dumpFile,
    });
  });

  afterEach(async () => {
    clearRequestDumpRouteForTests();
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

  test("registered route lands masked dump line via kernel", async () => {
    expect(await startKernel()).toBe("trusted");
    setRequestDumpRoute(kernel!, workspace);
    await maybeDumpProviderRequest("anthropic", { model: "m1", api_key: "sk-secret-123" });
    expect(existsSync(dumpFile)).toBe(true);
    const text = readFileSync(dumpFile, "utf8");
    expect(text).toContain("anthropic");
    expect(text).not.toContain("sk-secret-123");
  }, 60_000);

  test("fs.write deny policy keeps dump absent", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    setRequestDumpRoute(kernel!, workspace);
    await maybeDumpProviderRequest("anthropic", { model: "m1" });
    expect(existsSync(dumpFile)).toBe(false);
  }, 60_000);
});
