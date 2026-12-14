/**
 * postmortem-kernel-route.test.ts — kernel-routed post-mortem persist
 * under EffectHost-on (ruling 1371; closes the 1202 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  loadPostmortems,
  postmortemPath,
  recordPostmortem,
  recordPostmortemGuarded,
  type RecordPostmortemInput,
} from "../../src/core/postmortem";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describePm = hasRustKernel ? describe : describe.skip;

function input(stateDir: string): RecordPostmortemInput {
  return {
    stateDir,
    sessionId: "s-pm-kr",
    terminal: "failed",
    failureClass: "tool_error",
    transcript: [{ seq: 1, role: "user", text: "run the failing thing" }],
    toolCalls: { bash: 2 },
    now: 1_700_000_000_000,
  };
}

describePm("postmortem kernel route (ruling 1371)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let stateDir = "";

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-pm-kr-"));
    stateDir = workspaceStateDir(workspace);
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

  function startKernel(kStateDir?: string): Promise<string> {
    kernel = new KernelClient({
      workspace,
      stateDir: kStateDir ?? path.join(workspaceStateDir(workspace), "kernel"),
    });
    return kernel.start();
  }

  test("guarded persist lands record; sync path still refuses ambient", async () => {
    expect(await startKernel()).toBe("trusted");
    const record = await recordPostmortemGuarded(kernel!, workspace, input(stateDir));
    expect(record.sessionId).toBe("s-pm-kr");
    expect(record.id.startsWith("1700000000000-")).toBe(true);
    expect(existsSync(postmortemPath(stateDir, record.id))).toBe(true);
    const loaded = await loadPostmortems(stateDir);
    expect(loaded.corrupt).toBe(false);
    expect(loaded.postmortems.map((r) => r.id)).toEqual([record.id]);
    await expect(recordPostmortem(input(stateDir))).rejects.toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("fs.write deny policy refuses guarded persist (no file)", async () => {
    const kStateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(kStateDir, { recursive: true });
    writeFileSync(
      path.join(kStateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(kStateDir)).toBe("trusted");
    await expect(recordPostmortemGuarded(kernel!, workspace, input(stateDir))).rejects.toThrow();
    const dir = path.join(stateDir, "postmortems");
    const files = existsSync(dir) ? readdirSync(dir) : [];
    expect(files.filter((f) => f.endsWith(".json"))).toEqual([]);
  }, 60_000);
});
