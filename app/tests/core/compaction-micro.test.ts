/**
 * compaction-micro.test.ts — Dual-Path MicroCompact + 3-Failure AutoCompactCircuitBreaker tests.
 */
import { describe, expect, test } from "bun:test";
import type { ChatMsg } from "../../src/contracts";
import {
  AutoCompactCircuitBreaker,
  CLEARED_TOOL_RESULT_MARKER,
  COMPACTABLE_TOOLS,
  MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
  buildWarmCacheEdits,
  microCompactColdPath,
} from "../../src/core/compaction-micro";

function toolMsg(toolName: string, content: string, toolCallId?: string): ChatMsg {
  return { role: "tool", toolName, content, toolCallId };
}

describe("microCompactColdPath", () => {
  test("does nothing when gapMinutes is below gapThresholdMinutes", () => {
    const messages: ChatMsg[] = [
      toolMsg("read", "A".repeat(400)),
      toolMsg("shell", "B".repeat(400)),
      toolMsg("grep", "C".repeat(400)),
      toolMsg("glob", "D".repeat(400)),
    ];
    const res = microCompactColdPath(messages, { gapMinutes: 4.9, keepRecent: 1 });
    expect(res.clearedCount).toBe(0);
    expect(res.bytesReclaimed).toBe(0);
    expect(res.messages).toEqual(messages);
  });

  test("clears older COMPACTABLE_TOOLS results when gapMinutes >= threshold and preserves keepRecent", () => {
    const big = "X".repeat(200);
    const messages: ChatMsg[] = [
      { role: "user", content: "start" },
      toolMsg("read", big, "c1"),
      toolMsg("shell", big, "c2"),
      toolMsg("ask_user", "non-compactable answer", "c3"),
      toolMsg("grep", big, "c4"),
      toolMsg("web_search", big, "c5"),
      toolMsg("edit", big, "c6"),
    ];

    const snapshot = JSON.stringify(messages);
    const res = microCompactColdPath(messages, { gapMinutes: 5, keepRecent: 2 });

    // Input is never mutated
    expect(JSON.stringify(messages)).toBe(snapshot);

    // 5 compactable tool results total (read, shell, grep, web_search, edit); keepRecent=2 -> 3 cleared
    expect(res.clearedCount).toBe(3);
    expect(res.bytesReclaimed).toBe(3 * (200 - Buffer.byteLength(CLEARED_TOOL_RESULT_MARKER, "utf8")));
    expect(res.messages[1]!.content).toBe(CLEARED_TOOL_RESULT_MARKER);
    expect(res.messages[2]!.content).toBe(CLEARED_TOOL_RESULT_MARKER);
    expect(res.messages[3]!.content).toBe("non-compactable answer"); // untouched
    expect(res.messages[4]!.content).toBe(CLEARED_TOOL_RESULT_MARKER);
    expect(res.messages[5]!.content).toBe(big); // preserved
    expect(res.messages[6]!.content).toBe(big); // preserved
  });

  test("clamps keepRecent to Math.max(1, keepRecent) and resolves toolName via toolCallId", () => {
    const messages: ChatMsg[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tc-1", name: "web_fetch", arguments: "{}" },
          { id: "tc-2", name: "write", arguments: "{}" },
        ],
      },
      { role: "tool", toolCallId: "tc-1", content: "F".repeat(150) },
      { role: "tool", toolCallId: "tc-2", content: "W".repeat(150) },
    ];

    const res = microCompactColdPath(messages, { gapMinutes: 10, keepRecent: 0 });
    expect(res.clearedCount).toBe(1);
    expect(res.messages[1]!.content).toBe(CLEARED_TOOL_RESULT_MARKER);
    expect(res.messages[2]!.content).toBe("W".repeat(150)); // at least 1 preserved
  });

  test("COMPACTABLE_TOOLS contains all 8 expected tools", () => {
    for (const name of ["read", "shell", "grep", "glob", "web_search", "web_fetch", "edit", "write"]) {
      expect(COMPACTABLE_TOOLS.has(name)).toBe(true);
    }
  });
});

describe("buildWarmCacheEdits", () => {
  test("emits API-level cache_edits descriptors without mutating local message bytes", () => {
    const payload = "L".repeat(250);
    const messages: ChatMsg[] = [
      { role: "user", content: "inspect" },
      toolMsg("read", payload, "id-1"),
      toolMsg("glob", payload, "id-2"),
      toolMsg("todo", "keep me", "id-3"),
      toolMsg("shell", payload, "id-4"),
    ];
    const before = JSON.stringify(messages);

    const warm = buildWarmCacheEdits(messages, { keepRecent: 1 });
    expect(JSON.stringify(messages)).toBe(before); // non-mutating guarantee
    expect(warm.clearedCount).toBe(2);
    expect(warm.cache_edits).toHaveLength(2);
    expect(warm.cache_edits[0]).toMatchObject({
      type: "clear_tool_result",
      messageIndex: 1,
      toolCallId: "id-1",
      toolName: "read",
      originalBytes: 250,
      replacement: CLEARED_TOOL_RESULT_MARKER,
    });
    expect(warm.cache_edits[1]).toMatchObject({
      type: "clear_tool_result",
      messageIndex: 2,
      toolCallId: "id-2",
      toolName: "glob",
      originalBytes: 250,
      replacement: CLEARED_TOOL_RESULT_MARKER,
    });
    expect(warm.estimatedBytesReclaimed).toBe(
      2 * (250 - Buffer.byteLength(CLEARED_TOOL_RESULT_MARKER, "utf8")),
    );
  });
});

describe("AutoCompactCircuitBreaker", () => {
  test("trips after MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES (3) and resets on success", () => {
    expect(MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES).toBe(3);
    const breaker = new AutoCompactCircuitBreaker();

    expect(breaker.canAttempt().allowed).toBe(true);
    expect(breaker.recordFailure("timeout 1")).toBe(false);
    expect(breaker.canAttempt().allowed).toBe(true);
    expect(breaker.recordFailure("timeout 2")).toBe(false);
    expect(breaker.canAttempt().allowed).toBe(true);
    expect(breaker.recordFailure("timeout 3")).toBe(true);

    expect(breaker.isTripped()).toBe(true);
    expect(breaker.consecutiveFailures()).toBe(3);
    const blocked = breaker.canAttempt();
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("3 consecutive failures");

    breaker.recordSuccess();
    expect(breaker.isTripped()).toBe(false);
    expect(breaker.consecutiveFailures()).toBe(0);
    expect(breaker.canAttempt().allowed).toBe(true);

    breaker.recordFailure("after success");
    expect(breaker.isTripped()).toBe(false);
    breaker.reset();
    expect(breaker.reasons()).toEqual([]);
  });
});
