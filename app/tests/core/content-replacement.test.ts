/**
 * content-replacement.test.ts — Frozen spill/replacement decisions for prompt-cache stability.
 */
import { describe, expect, test } from "bun:test";
import {
  cloneContentReplacementState,
  createContentReplacementState,
  decideContentReplacement,
  restoreContentReplacementState,
  serializeContentReplacementRecord,
} from "../../src/core/content-replacement";

describe("content-replacement frozen spill decisions", () => {
  test("freezes a keep decision forever even if tighter limits are passed later", () => {
    const state = createContentReplacementState();
    const raw = "x".repeat(500);

    const first = decideContentReplacement(state, "tool-1", raw, { maxBytes: 1000, maxTokens: 500, now: () => 1000 });
    expect(first.action).toBe("keep");
    expect(first.frozen).toBe(false);
    expect(first.content).toBe(raw);
    expect(state.seenIds.has("tool-1")).toBe(true);
    expect(state.replacements.get("tool-1")?.action).toBe("keep");

    // Even with a much tighter cap later, the decision stays frozen as "keep"
    const second = decideContentReplacement(state, "tool-1", raw, { maxBytes: 50, maxTokens: 10 });
    expect(second.action).toBe("keep");
    expect(second.frozen).toBe(true);
    expect(second.content).toBe(raw);
    expect(second.decision.decidedAt).toBe(1000);
  });

  test("freezes a replace decision forever even if looser limits are passed later", () => {
    const state = createContentReplacementState();
    const raw = "line\n".repeat(1000);

    const first = decideContentReplacement(state, "tool-2", raw, {
      maxBytes: 200,
      maxTokens: 100,
      spillDir: "/tmp/spills",
      now: () => 2000,
    });
    expect(first.action).toBe("replace");
    expect(first.frozen).toBe(false);
    expect(first.content).toContain("[truncated:");
    expect(first.decision.spillPath).toContain("/tmp/spills/");
    expect(first.decision.artifactUri).toMatch(/^hz:\/\/artifact\//);
    expect(first.spill).toBeDefined();

    // Even with huge limits later, the exact replacement bytes are replayed
    const second = decideContentReplacement(state, "tool-2", raw, {
      maxBytes: 1_000_000,
      maxTokens: 1_000_000,
    });
    expect(second.action).toBe("replace");
    expect(second.frozen).toBe(true);
    expect(second.content).toBe(first.content);
    expect(second.spill).toBeUndefined();
  });

  test("supports custom buildReplacement and freezes its output", () => {
    const state = createContentReplacementState();
    let calls = 0;
    const raw = "a".repeat(300);

    const first = decideContentReplacement(state, "custom-1", raw, {
      maxBytes: 100,
      buildReplacement: (_text, id) => {
        calls += 1;
        return { text: `[custom-shrunk:${id}]`, spillPath: `/spills/${id}.txt` };
      },
    });
    const second = decideContentReplacement(state, "custom-1", raw, {
      maxBytes: 100,
      buildReplacement: () => {
        calls += 1;
        return { text: "should-not-run" };
      },
    });

    expect(calls).toBe(1);
    expect(first.content).toBe("[custom-shrunk:custom-1]");
    expect(second.content).toBe("[custom-shrunk:custom-1]");
    expect(second.frozen).toBe(true);
  });

  test("serializeContentReplacementRecord and restoreContentReplacementState round-trip cleanly", () => {
    const state = createContentReplacementState();
    const kept = decideContentReplacement(state, "k1", "small", { maxBytes: 100, now: () => 10 });
    const replaced = decideContentReplacement(state, "r1", "z".repeat(400), { maxBytes: 100, now: () => 20 });

    const serialized = serializeContentReplacementRecord(state);
    expect(serialized.version).toBe(1);
    expect(serialized.seenIds).toEqual(["k1", "r1"]);
    expect(serialized.replacements.length).toBe(2);

    const jsonRoundTrip = JSON.parse(JSON.stringify(serialized));
    const restored = restoreContentReplacementState(jsonRoundTrip);

    expect(restored.seenIds.has("k1")).toBe(true);
    expect(restored.seenIds.has("r1")).toBe(true);

    const replayedKeep = decideContentReplacement(restored, "k1", "small", { maxBytes: 1 });
    expect(replayedKeep.frozen).toBe(true);
    expect(replayedKeep.action).toBe("keep");
    expect(replayedKeep.content).toBe(kept.content);

    const replayedReplace = decideContentReplacement(restored, "r1", "z".repeat(400), { maxBytes: 10_000 });
    expect(replayedReplace.frozen).toBe(true);
    expect(replayedReplace.action).toBe("replace");
    expect(replayedReplace.content).toBe(replaced.content);
  });

  test("cloneContentReplacementState shares prior frozen decisions while isolating fork mutations", () => {
    const parent = createContentReplacementState();
    const shared = decideContentReplacement(parent, "shared-1", "w".repeat(500), { maxBytes: 100 });

    const fork = cloneContentReplacementState(parent);

    // Fork replays parent's frozen decision identically (prompt-cache prefix sharing)
    const forkReplay = decideContentReplacement(fork, "shared-1", "w".repeat(500), { maxBytes: 10_000 });
    expect(forkReplay.frozen).toBe(true);
    expect(forkReplay.content).toBe(shared.content);

    // New decisions in fork do not leak back to parent
    decideContentReplacement(fork, "fork-only", "hello", { maxBytes: 100 });
    expect(fork.seenIds.has("fork-only")).toBe(true);
    expect(parent.seenIds.has("fork-only")).toBe(false);

    // New decisions in parent do not leak into fork
    decideContentReplacement(parent, "parent-only", "world", { maxBytes: 100 });
    expect(parent.seenIds.has("parent-only")).toBe(true);
    expect(fork.seenIds.has("parent-only")).toBe(false);
  });
});
