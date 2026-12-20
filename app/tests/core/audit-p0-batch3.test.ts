import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { readSse } from "../../src/core/providers/sse";
import { ProviderTimeoutError, readWithIdleTimeout } from "../../src/core/providers/timeout";
import {
  isGitHubCopilotPolicyDenial,
  isMismatchedModelEntitlementDenial,
  isStalePayloadTooLarge,
} from "../../src/core/providers/failure-codes";
import {
  deduplicateToolCallIds,
  repairOrphanToolResults,
  type ApiMessageLike,
} from "../../src/core/api-normalize";
import {
  createFullscreenInputHistory,
  pushFullscreenHistoryEntry,
  shouldSkipHistory,
} from "../../src/tui/fullscreen-input-history";
import { VirtualFiles } from "../../src/tools/virtual-files";

describe("Audit P0 Batch 3 wire, transform, history & staging regression suite", () => {
  test("readWithIdleTimeout: caller abort takes strict priority over idle timeout", async () => {
    const ac = new AbortController();
    let cancelled = false;
    const hangingReader = {
      read: () => new Promise<{ done: boolean; value?: Uint8Array }>(() => {}),
      cancel: async () => {
        cancelled = true;
      },
    };
    setTimeout(() => ac.abort(new DOMException("User cancelled", "AbortError")), 15);
    await expect(readWithIdleTimeout(hangingReader, 500, ac.signal)).rejects.toThrow(/User cancelled|Abort/);
    expect(cancelled).toBe(true);
  });

  test("readSse: enforces pre-TTFB timeout and closes cleanly on terminal grace after [DONE]", async () => {
    const encoder = new TextEncoder();
    // 1. Pre-TTFB timeout fires when first byte never arrives.
    const neverStream = new ReadableStream<Uint8Array>({ start() {} });
    const iter1 = readSse(neverStream, { idleTimeoutMs: 5000, preTtfbTimeoutMs: 25 });
    await expect(iter1.next()).rejects.toBeInstanceOf(ProviderTimeoutError);

    // 2. Lingering stream after data: [DONE] exits cleanly after terminalGraceMs instead of waiting idleTimeoutMs.
    const lingeringStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: {\"ok\":true}\n\ndata: [DONE]\n\n"));
        // Intentionally never calls controller.close()
      },
    });
    const received: string[] = [];
    for await (const msg of readSse(lingeringStream, { idleTimeoutMs: 5000, terminalGraceMs: 25 })) {
      received.push(msg.data);
    }
    expect(received).toEqual(['{"ok":true}', "[DONE]"]);
  });

  test("failure-codes: classifies entitlement, Copilot policy, and stale-413 denials", () => {
    expect(isMismatchedModelEntitlementDenial(403, "Your plan does not include access to this model")).toBe(true);
    expect(isMismatchedModelEntitlementDenial(401, "Invalid API key")).toBe(false);
    expect(isGitHubCopilotPolicyDenial(403, "Copilot is disabled by your organization policy")).toBe(true);
    expect(isGitHubCopilotPolicyDenial(500, "Copilot is disabled")).toBe(false);
    expect(isStalePayloadTooLarge(413, "request size exceeds the limit of 32 MiB")).toBe(true);
    expect(isStalePayloadTooLarge(413, "prompt is too long")).toBe(false);
  });

  test("api-normalize: deduplicates tool call IDs in lockstep and converts orphan tool results", () => {
    const msgs: ApiMessageLike[] = [
      { role: "user", content: "run tools" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "call_1", content: "first result" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "call_1", content: "second result" },
      { role: "tool", toolCallId: "call_orphan", toolName: "shell", content: "stale output" },
    ];
    const deduped = deduplicateToolCallIds(msgs);
    expect(deduped[1]?.toolCalls?.[0]?.id).toBe("call_1");
    expect(deduped[2]?.toolCallId).toBe("call_1");
    expect(deduped[3]?.toolCalls?.[0]?.id).toBe("call_1__dup2");
    expect(deduped[4]?.toolCallId).toBe("call_1__dup2");

    const repaired = repairOrphanToolResults(deduped);
    expect(repaired[5]?.role).toBe("user");
    expect(String(repaired[5]?.content)).toContain("orphan tool result");
    expect(String(repaired[5]?.content)).toContain("stale output");
  });

  test("fullscreen-input-history: shouldSkipHistory blocks secret-bearing commands and tokens", () => {
    expect(shouldSkipHistory("/login")).toBe(true);
    expect(shouldSkipHistory("/secrets set FOO bar")).toBe(true);
    expect(shouldSkipHistory("/mcp add myserver --token abc123")).toBe(true);
    expect(shouldSkipHistory(`use ${"sk-ant-api03-" + "A".repeat(32)}`)).toBe(true);
    expect(shouldSkipHistory("explain src/core/loop.ts")).toBe(false);

    let hist = createFullscreenInputHistory();
    hist = pushFullscreenHistoryEntry(hist, "/login");
    hist = pushFullscreenHistoryEntry(hist, "normal prompt");
    expect(hist.entries).toEqual(["normal prompt"]);
  });

  test("VirtualFiles: stages writes, moves, and delete tombstones in memory without touching disk", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "hz-vfiles-"));
    try {
      const a = path.join(tmp, "a.txt");
      const b = path.join(tmp, "b.txt");
      writeFileSync(a, "original A\n", "utf8");

      const vf = new VirtualFiles();
      expect(await vf.read(a)).toBe("original A\n");
      await vf.write(a, "updated A\n");
      expect(await vf.read(a)).toBe("updated A\n");
      await vf.move(a, b);
      expect(await vf.exists(a)).toBe(false);
      expect(await vf.read(a)).toBeUndefined();
      expect(await vf.exists(b)).toBe(true);
      expect(await vf.read(b)).toBe("updated A\n");
      expect(vf.dirtyPaths()).toEqual([path.resolve(b)]);
      expect(vf.deletedPaths()).toEqual([path.resolve(a)]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
