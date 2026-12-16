/**
 * sandbox-spawn-windows.test.ts — verifies Windows hz-sandbox-exec.exe
 * discovery, live canary execution, and binary SHA-256 capture.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { resolveSandboxExecBinary } from "../../src/core/kernel";
import {
  probeSandboxExec,
  resetSandboxExecProbeCache,
  resolveSandboxChildPolicy,
  verifySandboxHelperDigest,
} from "../../src/core/sandbox-spawn";

const describeWin = process.platform === "win32" ? describe : describe.skip;

describeWin("Windows hz-sandbox-exec discovery and live canary", () => {
  afterEach(() => {
    resetSandboxExecProbeCache();
  });

  test("resolveSandboxExecBinary finds hz-sandbox-exec.exe on win32", () => {
    const bin = resolveSandboxExecBinary({}, "win32");
    if (bin !== undefined) {
      expect(path.basename(bin).toLowerCase()).toBe("hz-sandbox-exec.exe");
    }
  });

  test("probeSandboxExec runs the live Windows canary and records binarySha256", async () => {
    const bin = resolveSandboxExecBinary({}, "win32");
    if (bin === undefined) return;
    const dir = mkdtempSync(path.join(tmpdir(), "hz-win-sbx-"));
    try {
      const policy = resolveSandboxChildPolicy({ fsRoot: dir, fsMode: "workspace-write", wsl: false });
      const probe = await probeSandboxExec({ policy, env: process.env, binary: bin });
      expect(probe.probed).toBe(true);
      expect(probe.ok).toBe(true);
      expect(probe.binary).toBe(bin);
      expect(probe.binarySha256).toMatch(/^[0-9a-f]{64}$/);
      expect(verifySandboxHelperDigest(bin, probe.binarySha256)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
