/**
 * track-c-compaction-guard-reinjection.test.ts — Futile-compact loop guard,
 * outcome taxonomy, and post-compact re-injection hard token budgets.
 */
import { describe, expect, test } from "bun:test";
import {
  classifyCompactionOutcome,
  CompactionBreaker,
  isFutileCompaction,
} from "../../src/core/compaction-breaker";
import { guardPostCompactLoop } from "../../src/core/loop-compaction";
import {
  buildPostCompactReinjection,
  POST_COMPACT_MAX_FILE_TOKENS,
  POST_COMPACT_MAX_FILES,
  POST_COMPACT_MAX_FILES_TOTAL_TOKENS,
  POST_COMPACT_MAX_SKILL_TOKENS,
  POST_COMPACT_MAX_SKILLS_TOTAL_TOKENS,
  POST_COMPACT_TRUNCATION_MARKER,
} from "../../src/core/compaction";
import { parseContextFragments } from "../../src/core/context-fragments";
import type { ChatMsg } from "../../src/contracts";

describe("futile-compact loop guard & outcome taxonomy", () => {
  test("maps outcome taxonomy accurately", () => {
    expect(classifyCompactionOutcome("already_compacted")).toEqual({
      outcome: "already_compacted",
      disposition: "resume",
      pauseAutoCompaction: false,
    });
    expect(classifyCompactionOutcome("cancelled")).toEqual({
      outcome: "cancelled",
      disposition: "silent",
      pauseAutoCompaction: false,
    });
    expect(classifyCompactionOutcome("futile").disposition).toBe("pause_auto_compaction");
    expect(classifyCompactionOutcome("futile").pauseAutoCompaction).toBe(true);
    expect(classifyCompactionOutcome("error").disposition).toBe("pause_auto_compaction");
    expect(classifyCompactionOutcome("error").pauseAutoCompaction).toBe(true);
  });

  test("pauses auto-compaction when post-compact usage remains >= threshold", () => {
    const breaker = new CompactionBreaker({ threshold: 3 });
    expect(isFutileCompaction({ postCompactTokens: 90_000, thresholdTokens: 90_000 })).toBe(true);
    expect(isFutileCompaction({ postCompactTokens: 95_000, thresholdTokens: 90_000 })).toBe(true);
    expect(isFutileCompaction({ postCompactTokens: 89_999, thresholdTokens: 90_000 })).toBe(false);

    const decision = guardPostCompactLoop({
      breaker,
      postCompactTokens: 92_000,
      thresholdTokens: 90_000,
      preCompactTokens: 110_000,
    });
    expect(decision.outcome).toBe("futile");
    expect(decision.disposition).toBe("pause_auto_compaction");
    expect(decision.pauseAutoCompaction).toBe(true);
    expect(breaker.isAutoCompactionPaused()).toBe(true);
    expect(breaker.allowAttempt().allowed).toBe(false);
    expect(breaker.allowAttempt().reason).toMatch(/futile/i);

    // Resuming or resetting clears the pause
    breaker.resumeAutoCompaction();
    expect(breaker.isAutoCompactionPaused()).toBe(false);
    expect(breaker.allowAttempt().allowed).toBe(true);
  });

  test("already_compacted resumes and cancelled stays silent without pausing", () => {
    const breaker = new CompactionBreaker({ threshold: 3 });

    const already = guardPostCompactLoop({ breaker, outcome: "already_compacted" });
    expect(already.disposition).toBe("resume");
    expect(already.pauseAutoCompaction).toBe(false);
    expect(breaker.allowAttempt().allowed).toBe(true);

    const cancelled = guardPostCompactLoop({ breaker, outcome: "cancelled" });
    expect(cancelled.disposition).toBe("silent");
    expect(cancelled.pauseAutoCompaction).toBe(false);
    expect(breaker.allowAttempt().allowed).toBe(true);

    const errored = guardPostCompactLoop({ breaker, outcome: "error", reason: "provider 503" });
    expect(errored.disposition).toBe("pause_auto_compaction");
    expect(errored.pauseAutoCompaction).toBe(true);
    expect(breaker.allowAttempt().allowed).toBe(false);
    expect(breaker.failureCount()).toBe(1);
  });
});

describe("buildPostCompactReinjection hard token budgets", () => {
  test("exports exact hard budget constants", () => {
    expect(POST_COMPACT_MAX_FILES).toBe(5);
    expect(POST_COMPACT_MAX_FILE_TOKENS).toBe(5_000);
    expect(POST_COMPACT_MAX_FILES_TOTAL_TOKENS).toBe(50_000);
    expect(POST_COMPACT_MAX_SKILL_TOKENS).toBe(5_000);
    expect(POST_COMPACT_MAX_SKILLS_TOTAL_TOKENS).toBe(25_000);
  });

  test("enforces max 5 files x 5,000 tokens and skips files already in preserved tail", () => {
    const bigContent = "a".repeat(30_000); // 7,500 tokens > 5,000 cap
    const tailMsgs: ChatMsg[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-1", name: "read", arguments: JSON.stringify({ path: "src/tail-msg.ts" }) }],
      },
    ];

    const res = buildPostCompactReinjection({
      preservedTailFiles: ["src/already-in-tail.ts"],
      preservedTailMessages: tailMsgs,
      files: [
        { path: "src/already-in-tail.ts", content: "skip me" },
        { path: "src/tail-msg.ts", content: "skip me too" },
        { path: "src/f1.ts", content: bigContent },
        { path: "src/f2.ts", content: "ok 2" },
        { path: "src/f3.ts", content: "ok 3" },
        { path: "src/f4.ts", content: "ok 4" },
        { path: "src/f5.ts", content: "ok 5" },
        { path: "src/f6.ts", content: "should be dropped by 5-file cap" },
      ],
    });

    expect(res.skippedTailFiles).toEqual(["src/already-in-tail.ts", "src/tail-msg.ts"]);
    expect(res.includedFiles).toEqual(["src/f1.ts", "src/f2.ts", "src/f3.ts", "src/f4.ts", "src/f5.ts"]);
    expect(res.truncatedFiles).toEqual(["src/f1.ts"]);
    expect(res.sections.files).toContain(POST_COMPACT_TRUNCATION_MARKER);
    expect(res.tokensUsed.files).toBeLessThanOrEqual(POST_COMPACT_MAX_FILES_TOTAL_TOKENS);
  });

  test("enforces skills 5,000 each / 25,000 total most-recent-first with truncation marker", () => {
    // Each skill ~6,000 tokens (24,000 bytes) -> capped at 5,000 tokens each -> 5 skills fill 25,000 total, 6th omitted
    const largeSkill = "s".repeat(24_000);
    const res = buildPostCompactReinjection({
      skills: [
        { name: "oldest", content: largeSkill, lastUsedAt: 10 },
        { name: "s2", content: largeSkill, lastUsedAt: 20 },
        { name: "s3", content: largeSkill, lastUsedAt: 30 },
        { name: "s4", content: largeSkill, lastUsedAt: 40 },
        { name: "s5", content: largeSkill, lastUsedAt: 50 },
        { name: "newest", content: largeSkill, lastUsedAt: 60 },
      ],
    });

    expect(res.includedSkills).toEqual(["newest", "s5", "s4", "s3", "s2"]);
    expect(res.omittedSkills).toEqual(["oldest"]);
    expect(res.truncatedSkills.length).toBe(5);
    expect(res.tokensUsed.skills).toBeLessThanOrEqual(POST_COMPACT_MAX_SKILLS_TOTAL_TOKENS);
    expect(res.sections.skills).toContain(POST_COMPACT_TRUNCATION_MARKER);
  });

  test("includes plan-mode reminder and deferred-tools/MCP delta re-announcement", () => {
    const res = buildPostCompactReinjection({
      planMode: { active: true, planPath: ".hz/plan.md" },
      deferredTools: ["mcp:github:create_pr", "web_fetch"],
      mcpDelta: {
        added: ["desktop-commander:read_file"],
        removed: ["legacy:ping"],
        activeServers: ["desktop-commander"],
      },
    });

    expect(res.sections.planMode).toContain("Plan mode is currently ACTIVE");
    expect(res.sections.planMode).toContain(".hz/plan.md");
    expect(res.sections.toolsDelta).toContain("mcp:github:create_pr");
    expect(res.sections.toolsDelta).toContain("MCP added: desktop-commander:read_file");
    expect(res.sections.toolsDelta).toContain("MCP removed: legacy:ping");
    expect(res.sections.toolsDelta).toContain("MCP active servers: desktop-commander");

    const fragments = parseContextFragments(res.text);
    expect(fragments.map((f) => f.role)).toEqual(["compaction.plan-mode", "compaction.tools-delta"]);
  });
});
