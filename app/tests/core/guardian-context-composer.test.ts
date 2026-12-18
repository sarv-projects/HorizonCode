/**
 * guardian-context-composer.test.ts — Codex-style sectioned guardian-context composer
 * with per-section ByteCount budgets and full/delta cursor tracking.
 */
import { describe, expect, test } from "bun:test";
import {
  composeGuardianContext,
  GUARDIAN_CONTEXT_SECTIONS,
  type GuardianContextBudgets,
} from "../../src/core/guardian";

describe("guardian sectioned context composer", () => {
  test("supports all 6 named sections in canonical order on full composition", () => {
    const composed = composeGuardianContext({
      "native-tools": "read, edit, shell",
      subagent: "child-worker-1",
      auth: "scope=workspace-rw",
      sender: "user:sarv",
      "user-instructions": "Do not touch .env",
      transcript: "User asked to run tests",
    });

    expect(composed.mode).toBe("full");
    expect(composed.sections.map((s) => s.name)).toEqual([...GUARDIAN_CONTEXT_SECTIONS]);
    expect(composed.unchangedSections).toEqual([]);
    expect(composed.nextCursor.sequence).toBe(1);
    expect(composed.text).toContain('<guardian-context mode="full" sequence="1">');
    for (const name of GUARDIAN_CONTEXT_SECTIONS) {
      expect(composed.text).toContain(`<section name="${name}" status="full"`);
    }
  });

  test("enforces per-section ByteCount budgets including multibyte UTF-8 truncation", () => {
    const budgets: GuardianContextBudgets = {
      transcript: 32,
      "user-instructions": 100,
      sender: 0,
    };
    const composed = composeGuardianContext(
      {
        transcript: "🔥".repeat(20), // 80 UTF-8 bytes
        "user-instructions": "Short instruction",
        sender: "non-empty",
      },
      budgets,
    );

    const transcript = composed.sections.find((s) => s.name === "transcript")!;
    expect(transcript.truncated).toBe(true);
    expect(transcript.bytes).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(transcript.content, "utf8")).toBeLessThanOrEqual(32);
    expect(transcript.content.includes("\uFFFD")).toBe(false);

    const instructions = composed.sections.find((s) => s.name === "user-instructions")!;
    expect(instructions.truncated).toBe(false);
    expect(instructions.content).toBe("Short instruction");

    const sender = composed.sections.find((s) => s.name === "sender")!;
    expect(sender.truncated).toBe(true);
    expect(sender.bytes).toBe(0);
    expect(sender.content).toBe("");
  });

  test("tracks full/delta cursor state and omits unchanged sections on subsequent turns", () => {
    const first = composeGuardianContext(
      {
        transcript: "Turn 1",
        "user-instructions": "Stay within app/src/core",
        auth: "role=developer",
      },
      { transcript: 256, "user-instructions": 256, auth: 128 },
    );
    expect(first.mode).toBe("full");
    expect(first.sections.length).toBe(3);

    // Turn 2: only transcript changed; user-instructions & auth unchanged; subagent newly added
    const second = composeGuardianContext(
      {
        transcript: "Turn 1\nTurn 2",
        "user-instructions": "Stay within app/src/core",
        auth: "role=developer",
        subagent: "review-fork",
      },
      { transcript: 256, "user-instructions": 256, auth: 128, subagent: 128 },
      first.nextCursor,
    );

    expect(second.mode).toBe("delta");
    expect(second.nextCursor.sequence).toBe(2);
    expect(second.unchangedSections).toEqual(["user-instructions", "auth"]);
    expect(second.sections.map((s) => ({ name: s.name, status: s.status }))).toEqual([
      { name: "transcript", status: "delta" },
      { name: "subagent", status: "full" },
    ]);
    expect(second.text).toContain('<unchanged sections="user-instructions,auth" />');
    expect(second.text).not.toContain("Stay within app/src/core");
    expect(second.text).toContain("Turn 1\nTurn 2");
    expect(second.text).toContain("review-fork");
  });
});
