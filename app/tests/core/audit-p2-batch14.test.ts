import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApprovalRequest, ToolContext } from "../../src/contracts";
import {
  COUPLED_AT,
  DateCwdReminderInjector,
  planParallelBatches,
} from "../../src/core/loop";
import {
  detectGitOperationKind,
  isLockFile,
  LOCK_FILES,
  topoSortKahn,
} from "../../src/core/safe-git";
import {
  exportSessionBundle,
  importSessionBundleAtomic,
} from "../../src/core/session-transfer";
import {
  AbortableSemaphore,
  attributeSubagentError,
  buildAbortSalvageSnippet,
  evaluateSoftRequestBudget,
  MAX_YIELD_RETRIES,
} from "../../src/core/subagent";
import { VirtualFiles } from "../../src/tools/index";
import { shellTool } from "../../src/tools/shell";

describe("Audit P2 Batch 14 — live deep integration wiring", () => {
  test("shellTool escalates critical bash commands to explicit approval and fails closed", async () => {
    const prev = process.env.HZ_ALLOW_CRITICAL_BASH;
    delete process.env.HZ_ALLOW_CRITICAL_BASH;
    try {
      const seen: ApprovalRequest[] = [];
      const ac = new AbortController();
      const ctxDenied = {
        workspace: process.cwd(),
        cwd: process.cwd(),
        signal: ac.signal,
        guard: async () => ({ decision: "allow" as const }),
        approve: async (req: ApprovalRequest) => {
          seen.push(req);
          return false;
        },
      } as unknown as ToolContext;
      const resDenied = await shellTool.execute({ command: "rm -rf /" }, ctxDenied);
      expect(resDenied.ok).toBe(false);
      expect(resDenied.error ?? resDenied.output).toContain("declined by user");
      expect(seen.length).toBe(1);
      expect(seen[0]?.title).toContain("[CRITICAL:");

      const resForcePush = await shellTool.execute({ command: "git push --force origin main" }, ctxDenied);
      expect(resForcePush.ok).toBe(false);
      expect(seen.length).toBe(2);
      expect(seen[1]?.title).toContain("[CRITICAL:");
    } finally {
      if (prev !== undefined) process.env.HZ_ALLOW_CRITICAL_BASH = prev;
    }
  });

  test("session-transfer uses renameWithRetry/rmWithRetry for atomic export/import & rollback", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hz-b14-transfer-"));
    try {
      const bundlePath = path.join(dir, "bundle.json");
      const targetPath = path.join(dir, "session.db");
      writeFileSync(targetPath, "original-bytes", "utf8");

      const exported = await exportSessionBundle("sess-14", "new-payload", bundlePath);
      expect(exported.sessionId).toBe("sess-14");

      await expect(
        importSessionBundleAtomic(bundlePath, targetPath, {
          afterWrite: async () => {
            throw new Error("simulated post-check failure");
          },
        }),
      ).rejects.toThrow("simulated post-check failure");
      expect(readFileSync(targetPath, "utf8")).toBe("original-bytes");

      const imported = await importSessionBundleAtomic(bundlePath, targetPath);
      expect(imported.payload).toBe("new-payload");
      expect(readFileSync(targetPath, "utf8")).toBe("new-payload");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("safe-git, subagent, loop, and tools/index expose integrated audit helpers", async () => {
    expect(LOCK_FILES.size).toBeGreaterThanOrEqual(17);
    expect(isLockFile("package-lock.json")).toBe(true);
    expect(topoSortKahn(["a", "b"], [["a", "b"]]).order).toEqual(["a", "b"]);
    expect(typeof detectGitOperationKind).toBe("function");

    expect(MAX_YIELD_RETRIES).toBe(3);
    expect(evaluateSoftRequestBudget(10, 10)).toBe("wind_down");
    expect(attributeSubagentError(new Error("request timeout")).category).toBe("provider_transient");
    expect(buildAbortSalvageSnippet("partial result").length).toBeGreaterThan(0);
    const sem = new AbortableSemaphore(1);
    await sem.acquire();
    sem.release();

    expect(COUPLED_AT).toBe(0.35);
    const plan = planParallelBatches([
      { id: "t1", writes: ["a.ts"] },
      { id: "t2", writes: ["b.ts"] },
    ]);
    expect(plan.groups.length).toBe(2);
    const injector = new DateCwdReminderInjector();
    expect(injector.check("/tmp/w", new Date("2026-12-20T00:00:00Z"), { emitOnFirst: true })).toContain("environment-delta");

    const vf = new VirtualFiles();
    await vf.write("/tmp/virtual/hello.txt", "world");
    expect(await vf.read("/tmp/virtual/hello.txt")).toBe("world");
  });
});
