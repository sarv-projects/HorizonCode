/**
 * track-b-durability-and-resilience.test.ts — Track B unit tests:
 *  - ExecutionClaimStore (deepest-first orphan sweep + SQLite restart persistence)
 *  - SessionRunCoordinator write-ahead claim bracketing
 *  - normalizeMessagesForAPI + tombstonePartialAssistantMessage + RecoverableErrorGate
 *  - buildSchemaNotSentHint
 *  - DualRetrySchedule + x-should-retry + TLS cert no-retry
 */

import { afterAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
  DURABLE_MAX_RESUME_ATTEMPTS,
  ExecutionClaimStore,
  MAX_RESUME_ATTEMPTS,
  ResumeAttemptsExceeded,
  canResume,
  nextResumeAttempt,
} from "../../src/core/resume-attempts";
import { createSessionRunCoordinator } from "../../src/core/session-run-coordinator";
import {
  DEFAULT_ERROR_STRIP_TARGETS,
  RecoverableErrorGate,
  isRecoverableApiError,
  isTombstonedMessage,
  normalizeMessagesForAPI,
  sanitizeErrorToolResultContent,
  tombstonePartialAssistantMessage,
  type ApiMessageLike,
} from "../../src/core/api-normalize";
import { buildSchemaNotSentHint } from "../../src/core/tool-input-repair";
import {
  DualRetrySchedule,
  UNREACHABLE_WINDOW_MS,
  createDualRetrySchedule,
  isTlsCertError,
  isUnreachableNetworkError,
  parseShouldRetryHeader,
  retryDelayFor,
  retryPolicyForCode,
} from "../../src/core/providers/typed-retry-policy";
import { cleanupTemps, tempDir } from "./helpers";

afterAll(() => {
  cleanupTemps();
});

describe("ExecutionClaimStore (durable session claims + boot orphan sweeper)", () => {
  test("preserves backward-compatible pure resume-attempts exports", () => {
    expect(MAX_RESUME_ATTEMPTS).toBe(3);
    expect(DURABLE_MAX_RESUME_ATTEMPTS).toBe(10);
    expect(canResume({ sessionId: "s1", attempts: 2 })).toBe(true);
    expect(nextResumeAttempt({ sessionId: "s1", attempts: 2 }).attempts).toBe(3);
  });

  test("sweeps orphaned claims deepest-first (children before parents) and persists attempts across restarts", () => {
    const dir = tempDir("claims-");
    const dbPath = path.join(dir, "claims.sqlite");

    // Process 1 acquires parent -> child -> grandchild claims, plus a live sibling
    const store1 = new ExecutionClaimStore(dbPath);
    store1.acquireClaim("root-sess", { parentSessionId: null, ownerPid: 9001, nowMs: 1000 });
    store1.acquireClaim("child-sess", { parentSessionId: "root-sess", ownerPid: 9002, nowMs: 1001 });
    store1.acquireClaim("grandchild-sess", { parentSessionId: "child-sess", ownerPid: 9003, nowMs: 1002 });
    store1.acquireClaim("live-sess", { parentSessionId: null, ownerPid: 4242, nowMs: 1003 });
    store1.close();

    // Simulated restart: reopen DB from disk and sweep with only PID 4242 alive
    const store2 = new ExecutionClaimStore(dbPath);
    const sweep1 = store2.sweepOrphanedClaims((pid) => pid === 4242);

    expect(sweep1.swept.map((e) => e.sessionId)).toEqual(["grandchild-sess", "child-sess", "root-sess"]);
    expect(sweep1.swept.map((e) => e.depth)).toEqual([2, 1, 0]);
    expect(sweep1.resumable).toHaveLength(3);
    expect(sweep1.exhausted).toHaveLength(0);
    expect(store2.getClaim("live-sess")?.state).toBe("active");
    expect(store2.getClaim("grandchild-sess")?.attempts).toBe(1);

    // Simulate repeated crashes/restarts up to DURABLE_MAX_RESUME_ATTEMPTS (10)
    for (let i = 2; i <= DURABLE_MAX_RESUME_ATTEMPTS; i += 1) {
      store2.acquireClaim("grandchild-sess", { ownerPid: 9100 + i, nowMs: 2000 + i });
      const res = store2.sweepOrphanedClaims(() => false);
      const entry = res.swept.find((e) => e.sessionId === "grandchild-sess")!;
      expect(entry.attempts).toBe(i);
      expect(entry.resumable).toBe(true);
      expect(entry.state).toBe("orphaned");
    }

    // Attempt 11 is refused by acquireClaim
    expect(() => store2.acquireClaim("grandchild-sess", { ownerPid: 9999 })).toThrow(ResumeAttemptsExceeded);
    store2.close();

    // Verify exhaustion persists across another restart
    const store3 = new ExecutionClaimStore(dbPath);
    expect(store3.getClaim("grandchild-sess")?.attempts).toBe(DURABLE_MAX_RESUME_ATTEMPTS);
    store3.close();
  });

  test("SessionRunCoordinator acquires and releases/fails durable claims cleanly", async () => {
    const store = new ExecutionClaimStore(":memory:");
    let seenStateDuringDrain: string | undefined;

    const coord = createSessionRunCoordinator<string>({
      claimStore: store,
      ownerPid: 7777,
      drain: async (key) => {
        seenStateDuringDrain = store.getClaim(key)?.state;
        if (key === "boom") throw new Error("drain failed");
      },
    });

    await coord.run("ok-sess");
    expect(seenStateDuringDrain).toBe("active");
    expect(store.getClaim("ok-sess")?.state).toBe("released");

    await expect(coord.run("boom")).rejects.toThrow("drain failed");
    expect(store.getClaim("boom")?.state).toBe("failed");
    expect(store.getClaim("boom")?.attempts).toBe(1);
    store.close();
  });
});

describe("api-normalize (API-boundary resilience)", () => {
  test("normalizeMessagesForAPI applies errorStripTargets, merges consecutive users, strips orphaned thinking & empties, and sanitizes error tool results", () => {
    const partial = tombstonePartialAssistantMessage({
      role: "assistant",
      content: [{ type: "thinking", thinking: "unclosed thought" }],
      thinking: "unclosed thought",
    });
    expect(isTombstonedMessage(partial)).toBe(true);
    expect(partial.thinking).toBeUndefined();

    const messages: ApiMessageLike[] = [
      { role: "user", content: "first part" },
      // Empty / whitespace-only assistant message between two users should be stripped so users merge
      { role: "assistant", content: "   " },
      partial,
      // Orphaned thinking-only assistant message (no signature, no text) should be stripped
      { role: "assistant", content: [{ type: "thinking", thinking: "orphan" }] },
      { role: "user", content: "second part" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "valid signed", signature: "sig-123" },
          { type: "thinking", thinking: "unsigned drop me" },
          { type: "text", text: "calling tool" },
        ],
      },
      {
        role: "tool",
        toolCallId: "tc_1",
        isError: true,
        content: [
          { type: "text", text: "screenshot failed" },
          { type: "image", media_type: "image/png", base64: "AAAA" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "document", source: { type: "base64", data: "HUGE_PDF" } },
          { type: "text", text: "summarize this pdf" },
        ],
      },
    ];

    const normalized = normalizeMessagesForAPI(messages, {
      errorStripTargets: DEFAULT_ERROR_STRIP_TARGETS,
      lastError: new Error("PDF document too large: exceeds 32MB limit"),
    });

    // Consecutive users merged after stripping empty/tombstoned/orphaned-thinking assistants
    expect(normalized).toHaveLength(4);
    expect(normalized[0]).toEqual({ role: "user", content: "first part\n\nsecond part" });

    // Assistant keeps signed thinking + text, drops unsigned thinking
    expect(normalized[1]!.role).toBe("assistant");
    expect(normalized[1]!.content).toEqual([
      { type: "thinking", thinking: "valid signed", signature: "sig-123" },
      { type: "text", text: "calling tool" },
    ]);

    // Error tool result has image unconditionally stripped
    expect(normalized[2]!.role).toBe("tool");
    expect(normalized[2]!.content).toEqual([{ type: "text", text: "screenshot failed" }]);

    // Preceding user message had document block stripped due to PDF-too-large error
    expect(normalized[3]!.role).toBe("user");
    expect(normalized[3]!.content).toEqual([{ type: "text", text: "summarize this pdf" }]);
  });

  test("sanitizeErrorToolResultContent replaces image-only error tool results with placeholder text", () => {
    const out = sanitizeErrorToolResultContent([
      { type: "image_url", image_url: { url: "data:image/png;base64,abc" } },
    ]);
    expect(out).toEqual([{ type: "text", text: "[image omitted from error tool result]" }]);
  });

  test("isRecoverableApiError and RecoverableErrorGate withhold recoverable errors until recovery fails", () => {
    expect(isRecoverableApiError(new Error("prompt is too long: 210000 tokens"))).toBe(true);
    expect(isRecoverableApiError({ code: "CONTEXT_WINDOW_EXCEEDED" })).toBe(true);
    expect(isRecoverableApiError(new Error("max_output_tokens limit reached"))).toBe(true);
    expect(isRecoverableApiError(new Error("image too large for model"))).toBe(true);
    expect(isRecoverableApiError({ status: 413, message: "Payload Too Large" })).toBe(true);
    expect(isRecoverableApiError(new Error("Invalid API key (401)"))).toBe(false);

    const gate = new RecoverableErrorGate({ maxRecoveryAttempts: 2 });
    const ptl = new Error("prompt is too long");

    const d1 = gate.evaluate(ptl);
    expect(d1.action).toBe("withhold");
    expect(d1.recoverable).toBe(true);
    expect(gate.hasWithheldError()).toBe(true);

    // Non-recoverable errors emit immediately
    const authErr = new Error("Unauthorized");
    expect(gate.evaluate(authErr).action).toBe("emit");

    // Once recovery is proven to fail, gate releases the withheld error
    const released = gate.markRecoveryFailed();
    expect(released).toBe(ptl);
    expect(gate.hasWithheldError()).toBe(false);
    expect(gate.evaluate(ptl).action).toBe("emit");

    // Recovery success resets the gate
    gate.markRecoverySucceeded();
    expect(gate.evaluate(ptl).action).toBe("withhold");
  });
});

describe("tool-input-repair buildSchemaNotSentHint", () => {
  test("returns a clear discovery hint for undiscovered tools and undefined for discovered tools", () => {
    const hint = buildSchemaNotSentHint("github_create_pr", new Set(["read", "edit"]));
    expect(hint).toBeDefined();
    expect(hint).toContain("github_create_pr");
    expect(hint).toMatch(/tool_search|discover|schema/i);

    expect(buildSchemaNotSentHint("read", new Set(["read", "edit"]))).toBeUndefined();
    expect(buildSchemaNotSentHint("edit", ["read", "edit"])).toBeUndefined();
    expect(buildSchemaNotSentHint("   ", new Set())).toBeUndefined();
  });
});

describe("typed-retry-policy (dual retry schedule, TLS cert no-retry, x-should-retry)", () => {
  test("preserves existing retryPolicyForCode and retryDelayFor behavior", () => {
    expect(retryPolicyForCode("AUTH")).toBe("never");
    expect(retryPolicyForCode("RATE_LIMIT")).toBe("server_directed");
    expect(retryDelayFor("backoff", 1, undefined)).toBe(500);
  });

  test("never retries TLS/certificate errors", () => {
    const certErrors = [
      Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" }),
      Object.assign(new Error("leaf"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }),
      Object.assign(new Error("self-signed"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
      Object.assign(new Error("altname"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
      new Error("fetch failed", { cause: Object.assign(new Error("cert"), { code: "CERT_UNTRUSTED" }) }),
    ];
    const schedule = createDualRetrySchedule({ maxApiRetries: 4 });
    for (const err of certErrors) {
      expect(isTlsCertError(err)).toBe(true);
      const decision = schedule.decide({ error: err, code: "TRANSIENT" });
      expect(decision.shouldRetry).toBe(false);
      expect(decision.reason).toBe("tls_cert_error");
      expect(decision.apiAttemptsUsed).toBe(0);
    }
  });

  test("routes unreachable-network errors to separate 1-hour sliding window without consuming API retry allowance", () => {
    let now = 1_000_000;
    const schedule = new DualRetrySchedule({
      maxApiRetries: 2,
      maxUnreachableRetries: 3,
      unreachableWindowMs: UNREACHABLE_WINDOW_MS,
      now: () => now,
    });

    const netErrors = ["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "ECONNREFUSED", "EHOSTUNREACH"];
    for (const code of netErrors) {
      expect(isUnreachableNetworkError(Object.assign(new Error(code), { code }))).toBe(true);
    }

    // Consume all 3 unreachable-network retries in the current 1-hour window
    for (let i = 0; i < 3; i += 1) {
      const d = schedule.decide({ error: Object.assign(new Error("dns"), { code: "ENOTFOUND" }) });
      expect(d.shouldRetry).toBe(true);
      expect(d.bucket).toBe("network_unreachable");
      expect(d.apiAttemptsUsed).toBe(0);
      expect(d.unreachableAttemptsInWindow).toBe(i + 1);
    }

    // 4th unreachable error within same hour is denied, yet general API budget is still untouched (0 used)
    const blocked = schedule.decide({ error: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    expect(blocked.shouldRetry).toBe(false);
    expect(blocked.reason).toBe("unreachable_budget_exhausted");
    expect(blocked.apiAttemptsUsed).toBe(0);

    // General API retries still have full allowance (2 attempts)
    expect(schedule.decide({ code: "TRANSIENT" }).shouldRetry).toBe(true);
    expect(schedule.decide({ code: "TRANSIENT" }).shouldRetry).toBe(true);
    expect(schedule.decide({ code: "TRANSIENT" }).shouldRetry).toBe(false);
    expect(schedule.getApiAttemptsUsed()).toBe(2);

    // Advance clock past the 1-hour sliding window -> unreachable budget recovers
    now += UNREACHABLE_WINDOW_MS + 1;
    const recovered = schedule.decide({ error: Object.assign(new Error("net"), { code: "EHOSTUNREACH" }) });
    expect(recovered.shouldRetry).toBe(true);
    expect(recovered.bucket).toBe("network_unreachable");
    expect(recovered.unreachableAttemptsInWindow).toBe(1);
  });

  test("honors x-should-retry: true|false response headers", () => {
    expect(parseShouldRetryHeader(new Headers({ "x-should-retry": "true" }))).toBe(true);
    expect(parseShouldRetryHeader(new Headers({ "X-Should-Retry": "FALSE" }))).toBe(false);
    expect(parseShouldRetryHeader({})).toBeUndefined();

    const schedule = createDualRetrySchedule({ maxApiRetries: 3 });

    // Header false forbids retry even on TRANSIENT
    const dFalse = schedule.decide({
      code: "TRANSIENT",
      headers: new Headers({ "x-should-retry": "false" }),
    });
    expect(dFalse.shouldRetry).toBe(false);
    expect(dFalse.reason).toBe("header_forbids_retry");

    // Header true forces retry even on a code that normally would not retry (e.g. AUTH / OVERLOADED without Retry-After)
    const dTrue = schedule.decide({
      code: "OVERLOADED",
      headers: { "x-should-retry": "true" },
    });
    expect(dTrue.shouldRetry).toBe(true);
    expect(dTrue.reason).toBe("header_requests_retry");
    expect(dTrue.delayMs).toBeGreaterThan(0);
  });
});
