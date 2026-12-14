/**
 * journal-kernel-route.test.ts — kernel-routed change-journal appends
 * under EffectHost-on (ruling 1360; closes the 1193 OwnerLog-route OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { sha256Hex } from "../../src/contracts";
import { tryKernelWriteRoute } from "../../src/core/effect-kernel-mutation-route";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  __resetJournalForTests,
  bindJournalWorkspace,
  journalPath,
  lastChangeFor,
  recordChangeKernelRoute,
  reloadFromDisk,
} from "../../src/tools/change-journal";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeJournal = hasRustKernel ? describe : describe.skip;

describeJournal("change-journal kernel route (ruling 1360)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    __resetJournalForTests();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-journal-kr-"));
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
    __resetJournalForTests();
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* Windows handles still open; OS reclaims */
    }
  });

  test("recordChangeKernelRoute lands durable entry under EffectHost-on", async () => {
    kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspaceStateDir(workspace), "kernel"),
    });
    expect(await kernel.start()).toBe("trusted");
    const sessionId = "s-journal-kr";
    bindJournalWorkspace(sessionId, workspace);
    const target = path.join(workspace, "a.txt");
    writeFileSync(target, "new\n", "utf8");
    const refused = await recordChangeKernelRoute(kernel, sessionId, {
      path: target,
      rel: "a.txt",
      before: "old\n",
      afterSha256: sha256Hex("new\n"),
      at: Date.now(),
      tool: "write",
    });
    expect(refused).toBe(true); // recorded durably (boolean contract)
    const file = journalPath(workspace);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("a.txt");
    // Durable across an in-process reload (fresh state read).
    __resetJournalForTests();
    bindJournalWorkspace(sessionId, workspace);
    const loaded = reloadFromDisk(workspace);
    expect(loaded.entries.some((e) => e.path === target)).toBe(true);
    expect(lastChangeFor(sessionId, target)?.before).toBe("old\n");
  }, 60_000);

  test("kernel write route journals durably under EffectHost-on", async () => {
    kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspaceStateDir(workspace), "kernel"),
    });
    expect(await kernel.start()).toBe("trusted");
    const target = path.join(workspace, "b.txt");
    writeFileSync(target, "v1\n", "utf8");
    const out = await tryKernelWriteRoute(
      kernel,
      workspace,
      "s-journal-kr2",
      "eff-journal-kr2",
      { path: target, content: "v2\n" },
    );
    expect(out?.result.ok).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("v2\n");
    const file = journalPath(workspace);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("b.txt");
  }, 60_000);
});
