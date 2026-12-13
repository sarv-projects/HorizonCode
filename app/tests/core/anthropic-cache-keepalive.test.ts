import { afterEach, describe, expect, test } from "bun:test";
import type { Provider, ProviderEvent } from "../../src/contracts";
import {
  buildAnthropicCacheKeepalivePing,
  parseAnthropicCacheKeepaliveMaxPings,
  parseAnthropicCacheKeepaliveMs,
  startAnthropicCacheKeepalive,
  type KeepaliveIntervalHandle,
  type KeepaliveScheduler,
} from "../../src/core/providers/anthropic-cache-keepalive";

describe("anthropic cache keep-alive", () => {
  const prev = process.env.HZ_ANTHROPIC_CACHE_KEEPALIVE_MS;
  afterEach(() => {
    if (prev === undefined) delete process.env.HZ_ANTHROPIC_CACHE_KEEPALIVE_MS;
    else process.env.HZ_ANTHROPIC_CACHE_KEEPALIVE_MS = prev;
  });

  test("disabled unless HZ_ANTHROPIC_CACHE_KEEPALIVE_MS is at least 60s", () => {
    expect(parseAnthropicCacheKeepaliveMs({})).toBeUndefined();
    expect(parseAnthropicCacheKeepaliveMs({ HZ_ANTHROPIC_CACHE_KEEPALIVE_MS: "1000" })).toBeUndefined();
    expect(parseAnthropicCacheKeepaliveMs({ HZ_ANTHROPIC_CACHE_KEEPALIVE_MS: "300000" })).toBe(300_000);
  });

  test("start returns stop without scheduling when disabled", () => {
    const stop = startAnthropicCacheKeepalive({ intervalMs: undefined });
    expect(typeof stop).toBe("function");
    stop();
  });

  test("onMeasure appends local prefix line", () => {
    const notices: string[] = [];
    const scheduler: KeepaliveScheduler = {
      setInterval: (fn) => {
        fn();
        return {};
      },
      clearInterval: () => undefined,
    };
    const stop = startAnthropicCacheKeepalive({
      intervalMs: 60_000,
      onNotice: (m) => notices.push(m),
      onMeasure: () => "cacheable prefix: 2/2 messages",
      scheduler,
    });
    stop();
    expect(notices[0]).toContain("cacheable prefix");
  });

  test("injected scheduler fires no-op notice on interval", () => {
    const notices: string[] = [];
    const pending: Array<{ fn: () => void; ms: number; handle: KeepaliveIntervalHandle }> = [];
    const scheduler: KeepaliveScheduler = {
      setInterval: (fn, ms) => {
        const handle: KeepaliveIntervalHandle = {};
        pending.push({ fn, ms, handle });
        return handle;
      },
      clearInterval: (handle) => {
        const idx = pending.findIndex((p) => p.handle === handle);
        if (idx >= 0) pending.splice(idx, 1);
      },
    };

    const stop = startAnthropicCacheKeepalive({
      intervalMs: 120_000,
      onNotice: (m) => notices.push(m),
      scheduler,
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.ms).toBe(120_000);
    pending[0]!.fn();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("no-op ping");
    stop();
    expect(pending).toHaveLength(0);
    pending[0]?.fn();
    expect(notices).toHaveLength(1);
  });
});

function captureScheduler() {
  const pending: Array<{ fn: () => void; ms: number; handle: KeepaliveIntervalHandle }> = [];
  const scheduler: KeepaliveScheduler = {
    setInterval: (fn, ms) => {
      const handle: KeepaliveIntervalHandle = {};
      pending.push({ fn, ms, handle });
      return handle;
    },
    clearInterval: (handle) => {
      const idx = pending.findIndex((p) => p.handle === handle);
      if (idx >= 0) pending.splice(idx, 1);
    },
  };
  return { pending, scheduler };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("live cache keepalive ping (1274)", () => {
  test("parseAnthropicCacheKeepaliveMaxPings: absent/invalid unbounded, 0 disables, positive caps", () => {
    expect(parseAnthropicCacheKeepaliveMaxPings({})).toBeUndefined();
    expect(parseAnthropicCacheKeepaliveMaxPings({ HZ_ANTHROPIC_CACHE_KEEPALIVE_MAX_PINGS: "abc" })).toBeUndefined();
    expect(parseAnthropicCacheKeepaliveMaxPings({ HZ_ANTHROPIC_CACHE_KEEPALIVE_MAX_PINGS: "-2" })).toBeUndefined();
    expect(parseAnthropicCacheKeepaliveMaxPings({ HZ_ANTHROPIC_CACHE_KEEPALIVE_MAX_PINGS: "0" })).toBe(0);
    expect(parseAnthropicCacheKeepaliveMaxPings({ HZ_ANTHROPIC_CACHE_KEEPALIVE_MAX_PINGS: "12" })).toBe(12);
  });

  test("a supplied ping runs on tick and its detail reaches the notice", async () => {
    const { pending, scheduler } = captureScheduler();
    const notices: string[] = [];
    let calls = 0;
    const stop = startAnthropicCacheKeepalive({
      intervalMs: 60_000,
      scheduler,
      onNotice: (m) => notices.push(m),
      ping: async () => {
        calls += 1;
        return "; cache-read 123 tokens";
      },
    });
    pending[0]!.fn();
    await flush();
    expect(calls).toBe(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("pinged");
    expect(notices[0]).toContain("123");
    stop();
  });

  test("ping returning undefined (guard skip) stays silent", async () => {
    const { pending, scheduler } = captureScheduler();
    const notices: string[] = [];
    const stop = startAnthropicCacheKeepalive({
      intervalMs: 60_000,
      scheduler,
      onNotice: (m) => notices.push(m),
      ping: async () => undefined,
    });
    pending[0]!.fn();
    await flush();
    expect(notices).toHaveLength(0);
    stop();
  });

  test("a failing ping notices the failure and later ticks still run", async () => {
    const { pending, scheduler } = captureScheduler();
    const notices: string[] = [];
    let calls = 0;
    const stop = startAnthropicCacheKeepalive({
      intervalMs: 60_000,
      scheduler,
      onNotice: (m) => notices.push(m),
      ping: async () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
        return "; cache-read 7 tokens";
      },
    });
    pending[0]!.fn();
    await flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("ping failed");
    expect(notices[0]).toContain("boom");
    pending[0]!.fn();
    await flush();
    expect(calls).toBe(2);
    expect(notices[1]).toContain("pinged");
    stop();
  });

  test("maxPings caps live pings; further ticks are silent", async () => {
    const { pending, scheduler } = captureScheduler();
    const notices: string[] = [];
    let calls = 0;
    const stop = startAnthropicCacheKeepalive({
      intervalMs: 60_000,
      scheduler,
      maxPings: 1,
      onNotice: (m) => notices.push(m),
      ping: async () => {
        calls += 1;
        return "; cache-read 1 tokens";
      },
    });
    pending[0]!.fn();
    await flush();
    pending[0]!.fn();
    await flush();
    expect(calls).toBe(1);
    expect(notices).toHaveLength(1);
    stop();
  });

  test("overlapping ticks do not double-ping while one is in flight", async () => {
    const { pending, scheduler } = captureScheduler();
    const notices: string[] = [];
    let calls = 0;
    let release: (() => void) | undefined;
    const stop = startAnthropicCacheKeepalive({
      intervalMs: 60_000,
      scheduler,
      onNotice: (m) => notices.push(m),
      ping: () =>
        new Promise<string | undefined>((resolve) => {
          calls += 1;
          release = () => resolve("; cache-read 9 tokens");
        }),
    });
    pending[0]!.fn();
    pending[0]!.fn();
    await flush();
    expect(calls).toBe(1);
    release?.();
    await flush();
    expect(notices).toHaveLength(1);
    stop();
  });

  test("builder sends a 1-token no-tools-call request and reports cache-read usage", async () => {
    const seen: unknown[] = [];
    const provider: Provider = {
      name: "anthropic",
      async *stream(req) {
        seen.push(req);
        yield { type: "done", stopReason: "max_tokens", usage: { inputTokens: 100, cacheReadInputTokens: 42, outputTokens: 1 } } as ProviderEvent;
      },
    };
    const ping = buildAnthropicCacheKeepalivePing({
      provider: () => provider,
      model: () => "claude-test",
      system: () => "SYS",
      messages: () => [{ role: "user", content: "hi" }],
      tools: () => [{ name: "read", description: "r", parameters: {} }],
    });
    const detail = await ping();
    expect(detail).toContain("42");
    const req = seen[0] as { maxTokens?: number; toolChoice?: string; model?: string; system?: string };
    expect(req.maxTokens).toBe(1);
    expect(req.toolChoice).toBe("none");
    expect(req.model).toBe("claude-test");
    expect(req.system).toBe("SYS");
  });

  test("builder skips when canPing is false and surfaces provider errors", async () => {
    let streamed = 0;
    const provider: Provider = {
      name: "anthropic",
      async *stream() {
        streamed += 1;
        yield { type: "error", message: "upstream down" } as ProviderEvent;
      },
    };
    const base = {
      provider: () => provider,
      model: () => "claude-test",
      system: () => "SYS",
      messages: () => [{ role: "user" as const, content: "hi" }],
      tools: () => [],
    };
    const gated = buildAnthropicCacheKeepalivePing({ ...base, canPing: () => false });
    expect(await gated()).toBeUndefined();
    expect(streamed).toBe(0);
    const live = buildAnthropicCacheKeepalivePing(base);
    await expect(live()).rejects.toThrow("upstream down");
  });
});
