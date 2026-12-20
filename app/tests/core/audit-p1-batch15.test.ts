import { describe, expect, test } from "bun:test";
import { PromptFollowUpQueue, YieldQueue } from "../../src/core/loop";
import { HmacSecretObfuscator, passesLuhn, PiiVault } from "../../src/core/pii-vault";
import { CacheWarmerCap, startAnthropicCacheKeepalive } from "../../src/core/providers/anthropic-cache-keepalive";
import {
  buildLocalHandoff,
  exportSessionBundle,
  importSessionBundleAtomic,
  MAX_SESSION_TRANSFER_BYTES,
  ORPHAN_HANGUP_GRACE_MS,
  resolveRestoredSessionModel,
} from "../../src/core/session";
import { ApprovalBroker } from "../../src/tui/approval";

describe("Audit P1 Batch 15 — final deep integration wiring", () => {
  test("anthropic-cache-keepalive uses CacheWarmerCap to bound live pings", async () => {
    let tickFn: (() => void) | undefined;
    let pingCount = 0;
    const stop = startAnthropicCacheKeepalive({
      intervalMs: 60_000,
      maxPings: 2,
      ping: async () => {
        pingCount += 1;
        return "; cache-read 100 tokens";
      },
      scheduler: {
        setInterval: (fn) => {
          tickFn = fn;
          return {};
        },
        clearInterval: () => undefined,
      },
    });
    expect(typeof tickFn).toBe("function");
    tickFn?.();
    await Promise.resolve();
    tickFn?.();
    await Promise.resolve();
    tickFn?.();
    await Promise.resolve();
    expect(pingCount).toBe(2);
    stop();

    const cap = new CacheWarmerCap(1);
    expect(cap.tryConsume()).toBe(true);
    expect(cap.tryConsume()).toBe(false);
  });

  test("session.ts exposes transfer, local-handoff, and orphan/model-restore helpers", () => {
    expect(MAX_SESSION_TRANSFER_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(ORPHAN_HANGUP_GRACE_MS).toBe(150_000);
    expect(typeof exportSessionBundle).toBe("function");
    expect(typeof importSessionBundleAtomic).toBe("function");

    const brief = buildLocalHandoff([
      { role: "user", content: "Fix src/core/session.ts" },
      { role: "assistant", content: "Done." },
    ]);
    expect(brief).toContain("src/core/session.ts");

    const fallback = resolveRestoredSessionModel("removed-model", ["claude-sonnet-4-5"], "claude-sonnet-4-5");
    expect(fallback.fellBack).toBe(true);
    expect(fallback.model).toBe("claude-sonnet-4-5");
  });

  test("loop.ts, tui/approval.ts, and pii-vault.ts expose integrated helpers without regressing KEEP HZ invariants", async () => {
    const yq = new YieldQueue<string>();
    yq.push("step-1");
    expect((await yq.next()).value).toBe("step-1");
    const fq = new PromptFollowUpQueue();
    fq.enqueue("next prompt");
    expect(fq.drainNext()?.text).toBe("next prompt");

    const broker = new ApprovalBroker<{ cmd: string }>();
    const req = { cmd: "ls" };
    const { id, promise } = broker.requestApproval(req);
    req.cmd = "mutated";
    expect(broker.decide(id, true)).toBe(true);
    expect(await promise).toBe(true);
    expect(broker.journal()[0]?.request.cmd).toBe("ls");

    const obf = new HmacSecretObfuscator("test-key");
    const masked = obf.obfuscate("sk-live-secret-123456");
    expect(obf.obfuscate("sk-live-secret-123456")).toBe(masked);
    expect(obf.restoreInText(`token=${masked}`)).toBe("token=sk-live-secret-123456");
    expect(passesLuhn("4111111111111111")).toBe(true);
    const vault = new PiiVault();
    const tokenized = vault.tokenizeText("contact alice@example.com");
    expect(vault.detokenizeText(tokenized, { destination: "unlisted", allowlist: ["crm:*"] })).toBe(tokenized);
  });
});
