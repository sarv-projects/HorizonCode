import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EventTypes } from "../src/contracts";
import { InstructionBlobStore, computeInstructionDelta } from "../src/core/instruction-blob";
import { ExecutionClaimStore } from "../src/core/resume-attempts";
import {
  appendSessionEvent,
  readSessionEvents,
  verifySessionEventChain,
} from "../src/core/session-event-store";
import { SessionInboxStore, recoverCrashedSessions } from "../src/core/session-inbox";

function createEventTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_event (
      id TEXT PRIMARY KEY,
      aggregate_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      ts TEXT NOT NULL,
      type TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      prev_digest TEXT,
      digest TEXT NOT NULL
    );
  `);
}

describe("session-inbox durability, control boundaries, and crash recovery", () => {
  test("steer drains independently at mid-turn while compact/move barriers block later queued prompts", () => {
    const inbox = new SessionInboxStore(":memory:");
    try {
      const p1 = inbox.enqueue({ sessionId: "s1", kind: "prompt", payload: { text: "first" } });
      const compact = inbox.enqueue({ sessionId: "s1", kind: "compact", payload: { reason: "window" } });
      const p2 = inbox.enqueue({ sessionId: "s1", kind: "prompt", payload: { text: "after compact" } });
      const steer = inbox.enqueue({ sessionId: "s1", kind: "steer", payload: { text: "focus on tests" } });

      // Mid-turn steer drain pulls only steer items, leaving queue + barrier untouched
      const steers = inbox.drainPendingSteer("s1");
      expect(steers.map((s) => s.id)).toEqual([steer.id]);
      expect(inbox.pendingCount("s1")).toBe(3);

      // Next queued item is p1
      const c1 = inbox.claimNextQueued("s1");
      expect(c1?.id).toBe(p1.id);
      inbox.markDone(c1!.id);

      // Next queued item is the compact control barrier
      const c2 = inbox.claimNextQueued("s1");
      expect(c2?.id).toBe(compact.id);

      // While compact is claimed (in-flight), p2 MUST NOT bypass the barrier
      expect(inbox.claimNextQueued("s1")).toBeNull();

      // Completing compact unlocks p2
      inbox.markDone(c2!.id);
      const c3 = inbox.claimNextQueued("s1");
      expect(c3?.id).toBe(p2.id);
    } finally {
      inbox.close();
    }
  });

  test("rejects steer deliveryMode on compact/move control barriers", () => {
    const inbox = new SessionInboxStore(":memory:");
    try {
      expect(() =>
        inbox.enqueue({
          sessionId: "s1",
          kind: "move",
          deliveryMode: "steer",
          payload: { to: "/tmp/new" },
        }),
      ).toThrow(/must use queue deliveryMode/);
    } finally {
      inbox.close();
    }
  });

  test("boot crash recovery sweeps dead PIDs, orphan-fails streaming tool calls, requeues inbox, and logs valid instruction delta chain", () => {
    const db = new Database(":memory:");
    createEventTable(db);
    const claims = new ExecutionClaimStore(db);
    const inbox = new SessionInboxStore(db);
    const blobs = new InstructionBlobStore();

    try {
      // Simulate an active session owned by a PID (999999) that crashes mid-turn
      claims.acquireClaim("s-crash", { ownerPid: 999999 });
      const queued = inbox.enqueue({ sessionId: "s-crash", kind: "prompt", payload: { text: "deploy" } });
      const claimed = inbox.claimNextQueued("s-crash");
      expect(claimed?.id).toBe(queued.id);

      // One tool completed safely; one streaming tool was mid-flight when process died
      inbox.recordToolStart("s-crash", "tc-done", "fs_read", 999999, 1000);
      inbox.recordToolSettled("tc-done", "completed", undefined, 1050);
      inbox.recordToolStart("s-crash", "tc-stale", "shell_exec", 999999, 1100);

      // Record initial instruction snapshot delta in session_event
      const snap1 = blobs.snapshot([
        { key: "system:core", kind: "system", content: "Core rules" },
      ]).snapshot;
      const d1 = computeInstructionDelta(null, snap1)!;
      appendSessionEvent(db, {
        aggregateId: "s-crash",
        type: EventTypes.sessionInstructionsUpdated,
        actorKind: "system",
        actorId: "runtime",
        payload: d1 as unknown as Record<string, unknown>,
      });

      // Boot recovery with PID 999999 dead
      const report = recoverCrashedSessions(claims, inbox, {
        isPidAlive: () => false,
        nowMs: 2000,
      });

      expect(report.sweep.resumable.map((e) => e.sessionId)).toEqual(["s-crash"]);
      expect(report.requeuedInboxCounts.get("s-crash")).toBe(1);
      expect(inbox.pendingCount("s-crash")).toBe(1);

      const failed = report.orphanFailedToolsBySession.get("s-crash") ?? [];
      expect(failed.map((t) => t.toolCallId)).toEqual(["tc-stale"]);
      expect(failed[0].state).toBe("orphaned_failed");
      expect(failed[0].reason).toContain("not replayed");

      // Completed tool remained untouched
      const allTools = inbox.listInflightTools("s-crash");
      expect(allTools.find((t) => t.toolCallId === "tc-done")?.state).toBe("completed");
      expect(allTools.find((t) => t.toolCallId === "tc-stale")?.state).toBe("orphaned_failed");

      // Append recovery event and verify hash chain remains unbroken
      appendSessionEvent(db, {
        aggregateId: "s-crash",
        type: EventTypes.toolResult,
        actorKind: "system",
        actorId: "crash-recovery",
        payload: {
          toolCallId: failed[0].toolCallId,
          status: "orphaned_failed",
          reason: failed[0].reason,
        },
      });
      const events = readSessionEvents(db, "s-crash");
      expect(events.length).toBe(2);
      expect(verifySessionEventChain(events)).toEqual({ ok: true });
    } finally {
      db.close();
    }
  });
});
