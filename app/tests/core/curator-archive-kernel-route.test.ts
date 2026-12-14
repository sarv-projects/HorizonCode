/**
 * curator-archive-kernel-route.test.ts — kernel-routed curator archive
 * append under EffectHost-on (ruling 1381; closes 1201 archive OPEN).
 * curate() orchestration itself remains sync-refusing (named residual).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendArchiveArtifacts,
  appendArchiveArtifactsGuarded,
  curatorArchivePath,
  loadArchiveLog,
  saveCuratorArchiveViaKernel,
  takePreRunSnapshot,
  type ArchivedProposal,
} from "../../src/core/curator-archive";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeArchive = hasRustKernel ? describe : describe.skip;

function row(digestChar: string, snapshot: ReturnType<typeof takePreRunSnapshot>): ArchivedProposal {
  return { digest: digestChar.repeat(64), kind: "skill", title: `t-${digestChar}`, snapshot } as never;
}

describeArchive("curator archive kernel route (ruling 1381)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let stateDir = "";

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-arch-kr-"));
    stateDir = path.join(workspaceStateDir(workspace), "curator");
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

  test("guarded append lands chained lines; dedup on replay; sync still refuses", async () => {
    expect(await startKernel()).toBe("trusted");
    const snap = takePreRunSnapshot("batch-bytes", () => "2026-12-15T00:00:00.000Z");
    const delta = { rows: [row("a", snap), row("b", snap)] };
    const first = await appendArchiveArtifactsGuarded(kernel!, workspace, stateDir, delta);
    expect(first.appendedLines).toBe(1);
    expect(existsSync(curatorArchivePath(stateDir))).toBe(true);
    const loaded = loadArchiveLog(stateDir);
    expect(loaded.archive.proposals.map((p) => p.digest)).toEqual(["a".repeat(64), "b".repeat(64)]);
    const replay = await appendArchiveArtifactsGuarded(kernel!, workspace, stateDir, delta);
    expect(replay.appendedLines).toBe(0);
    expect(() => appendArchiveArtifacts(stateDir, delta)).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("saveCuratorArchiveViaKernel persists snapshot-only append", async () => {
    expect(await startKernel()).toBe("trusted");
    const snap = takePreRunSnapshot("batch-bytes", () => "2026-12-15T00:00:00.000Z");
    await appendArchiveArtifactsGuarded(kernel!, workspace, stateDir, { rows: [row("a", snap)] });
    const before = loadArchiveLog(stateDir);
    const snap2 = takePreRunSnapshot("batch-2", () => "2026-12-16T00:00:00.000Z");
    await saveCuratorArchiveViaKernel(kernel!, workspace, stateDir, before.archive, { snapshot: snap2 });
    const after = loadArchiveLog(stateDir);
    expect(after.lines.length).toBe(before.lines.length + 1);
  }, 60_000);

  test("fs.write deny policy refuses guarded append (no file)", async () => {
    const kStateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(kStateDir, { recursive: true });
    writeFileSync(
      path.join(kStateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(kStateDir)).toBe("trusted");
    const snap = takePreRunSnapshot("batch-bytes", () => "2026-12-15T00:00:00.000Z");
    await expect(appendArchiveArtifactsGuarded(kernel!, workspace, stateDir, { rows: [row("a", snap)] })).rejects.toThrow();
    expect(existsSync(curatorArchivePath(stateDir))).toBe(false);
  }, 60_000);
});
