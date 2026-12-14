/**
 * verification-kernel-route.test.ts — kernel-routed verification artifact
 * + unknown-evidence bundle writes under EffectHost-on (ruling 1374;
 * closes the 1187 OPEN for both routes).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  buildVerificationArtifact,
  writeVerificationArtifact,
  writeVerificationArtifactGuarded,
} from "../../src/core/verification-artifact";
import {
  writeUnknownEvidenceBundle,
  writeUnknownEvidenceBundleGuarded,
  type UnknownEvidenceBundleV1,
} from "../../src/core/unknown-evidence";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeRoute = hasRustKernel ? describe : describe.skip;

function bundle(): UnknownEvidenceBundleV1 {
  return {
    version: 1,
    sessionId: "s-unk-kr",
    exportedAt: "2026-12-15T00:00:00.000Z",
    effects: [
      {
        effectId: "e1",
        tool: "bash",
        callId: "c1",
        record: { apiKey: "sk-proj-1234567890abcdef" } as never,
      },
    ],
  };
}

describeRoute("verification + unknown-evidence kernel routes (ruling 1374)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-verif-kr-"));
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

  test("guarded verification artifact lands; sync writer still refuses", async () => {
    expect(await startKernel()).toBe("trusted");
    const artifact = buildVerificationArtifact({ goal: "ship the route" });
    const out = await writeVerificationArtifactGuarded(kernel!, workspace, artifact);
    expect(existsSync(out)).toBe(true);
    expect(JSON.parse(readFileSync(out, "utf8")).goal).toBe("ship the route");
    await expect(writeVerificationArtifact(workspace, artifact)).rejects.toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("guarded unknown-evidence bundle lands masked; sync writer refuses", async () => {
    expect(await startKernel()).toBe("trusted");
    const out = await writeUnknownEvidenceBundleGuarded(kernel!, workspace, bundle());
    expect(existsSync(out)).toBe(true);
    const text = readFileSync(out, "utf8");
    expect(text).toContain("s-unk-kr");
    expect(text).not.toContain("sk-proj-1234567890abcdef");
    expect(() => writeUnknownEvidenceBundle(workspace, bundle())).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("fs.write deny policy refuses guarded verification write (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const artifact = buildVerificationArtifact({ goal: "denied" });
    await expect(writeVerificationArtifactGuarded(kernel!, workspace, artifact)).rejects.toThrow();
    const expected = path.join(workspaceStateDir(workspace), "verification", `artifact-${artifact.artifactDigest.slice(0, 16)}.json`);
    expect(existsSync(expected)).toBe(false);
  }, 60_000);
});
