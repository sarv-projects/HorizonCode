import { describe, expect, test } from "bun:test";
import { PromptFollowUpQueue, YieldQueue } from "../../src/core/yield-queue";
import { renameWithRetry, rmWithRetry } from "../../src/core/fs-rename-retry";
import {
  CacheWarmerCap,
  ORPHAN_HANGUP_GRACE_MS,
  resolveRestoredSessionModel,
} from "../../src/core/orphan-hangup";
import { HmacSecretObfuscator } from "../../src/core/hmac-secret-obfuscator";

describe("Audit P1 Batch 12: yield queue, Windows AV fs retry, orphan/cache-warmer, and HMAC secret obfuscator", () => {
  test("YieldQueue delivers buffered/awaited items in FIFO order and PromptFollowUpQueue drains cleanly", async () => {
    const q = new YieldQueue<number>(4);
    expect(q.push(1)).toBe(true);
    expect(q.push(2)).toBe(true);
    q.close();
    expect(q.push(3)).toBe(false);

    const seen: number[] = [];
    for await (const n of q) seen.push(n);
    expect(seen).toEqual([1, 2]);

    const fu = new PromptFollowUpQueue(2);
    expect(fu.enqueue("  first  ")?.text).toBe("first");
    expect(fu.enqueue("second")?.text).toBe("second");
    expect(fu.enqueue("third")).toBeNull(); // capped at 2
    expect(fu.drainNext()?.text).toBe("first");
    expect(fu.drainAll().map((x) => x.text)).toEqual(["second"]);
  });

  test("renameWithRetry and rmWithRetry recover from transient Windows AV EPERM/EBUSY locks", async () => {
    let renameTries = 0;
    await renameWithRetry("a.tmp", "a.txt", {
      maxAttempts: 4,
      baseDelayMs: 1,
      sleepFn: async () => {},
      renameFn: async () => {
        renameTries += 1;
        if (renameTries < 3) {
          const e = new Error("busy") as NodeJS.ErrnoException;
          e.code = "EBUSY";
          throw e;
        }
      },
    });
    expect(renameTries).toBe(3);

    let rmTries = 0;
    await rmWithRetry("dir", {
      maxAttempts: 3,
      baseDelayMs: 1,
      sleepFn: async () => {},
      rmFn: async () => {
        rmTries += 1;
        if (rmTries < 2) {
          const e = new Error("perm") as NodeJS.ErrnoException;
          e.code = "EPERM";
          throw e;
        }
      },
    });
    expect(rmTries).toBe(2);
  });

  test("orphan-hangup exports 150s grace, bounds CacheWarmerCap, and falls back missing session models", () => {
    expect(ORPHAN_HANGUP_GRACE_MS).toBe(150_000);

    const cap = new CacheWarmerCap(2);
    expect(cap.tryConsume()).toBe(true);
    expect(cap.tryConsume()).toBe(true);
    expect(cap.tryConsume()).toBe(false);
    expect(cap.exhausted()).toBe(true);
    cap.reset();
    expect(cap.tryConsume()).toBe(true);

    const ok = resolveRestoredSessionModel("claude-sonnet-4-5", ["claude-sonnet-4-5", "gpt-4o"], "gpt-4o");
    expect(ok).toEqual({ model: "claude-sonnet-4-5", fellBack: false });

    const fb = resolveRestoredSessionModel("deprecated-model", ["claude-sonnet-4-5", "gpt-4o"], "gpt-4o");
    expect(fb.model).toBe("gpt-4o");
    expect(fb.fellBack).toBe(true);
    expect(fb.notice).toContain("deprecated-model");
  });

  test("HmacSecretObfuscator is cache-idempotent and reversible", () => {
    const obf = new HmacSecretObfuscator("fixed-test-session-key");
    const secret = "ghp_ExampleSecretToken1234567890";
    const t1 = obf.obfuscate(secret);
    const t2 = obf.obfuscate(secret);
    expect(t1).toBe(t2);
    expect(t1).toMatch(/^\[SECRET:[0-9a-f]{12}\]$/);

    const masked = obf.obfuscateInText(`token=${secret} again=${secret}`, [secret]);
    expect(masked).not.toContain(secret);
    expect(masked).toBe(`token=${t1} again=${t1}`);
    expect(obf.restoreInText(masked)).toBe(`token=${secret} again=${secret}`);
  });
});
