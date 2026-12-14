/**
 * spend-ledger-kernel-route.test.ts — kernel-routed spend ledger writes
 * under EffectHost-on (ruling 1357; closes the 1191 OwnerLog-route OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { SpendLedger } from "../../src/core/spend-ledger";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeSpend = hasRustKernel ? describe : describe.skip;

describeSpend("spend ledger kernel route (ruling 1357)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-spend-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "default",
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

  test("guarded reserve/settle/release land via kernel fs.write under EffectHost-on", async () => {
    kernel = new KernelClient({ workspace, stateDir: path.join(workspace, ".hzcode", "kernel") });
    expect(await kernel.start()).toBe("trusted");
    const ledger = new SpendLedger(workspace, { limitMicroUsd: 10_000_000 });
    const reservation = await ledger.reserveGuarded(kernel, 1.25, { sessionId: "s-spend-kr" });
    expect(reservation.amountMicroUsd).toBe(1_250_000);
    expect(existsSync(ledger.file)).toBe(true);
    const onDisk = JSON.parse(readFileSync(ledger.file, "utf8")) as { spentMicroUsd: number; reservations: unknown[] };
    expect(onDisk.reservations).toHaveLength(1);
    const settled = await ledger.settleGuarded(kernel, reservation.id, 1.1, "step 1");
    expect(settled.spentUsd).toBeCloseTo(1.1, 6);
    const after = JSON.parse(readFileSync(ledger.file, "utf8")) as { spentMicroUsd: number; reservations: unknown[] };
    expect(after.spentMicroUsd).toBe(1_100_000);
    expect(after.reservations).toHaveLength(0);
    // Sync path stays refused under EffectHost-on (1191) — guarded is the route.
    expect(() => ledger.reserve(0.5)).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("guarded reserve refuses when policy denies fs.write", async () => {
    const stateDir = path.join(workspace, ".hzcode", "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    kernel = new KernelClient({ workspace, stateDir });
    expect(await kernel.start()).toBe("trusted");
    const ledger = new SpendLedger(workspace, { limitMicroUsd: 10_000_000 });
    await expect(ledger.reserveGuarded(kernel, 1.0)).rejects.toThrow(/denied|refused/i);
    expect(existsSync(ledger.file)).toBe(false);
  }, 60_000);
});
