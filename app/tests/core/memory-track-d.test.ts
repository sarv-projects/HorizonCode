/**
 * memory-track-d.test.ts -- Track D memory retrieval & safety upgrades:
 * 1. True active store-day decay clock + bounded usage boost
 * 2. Transactional trash snapshots + restore + 30-day retention sweep
 * 3. Supersession terminal-successor redirect + cycle guard + matched_via
 * 4. Standalone open_todos sidecar lifecycle + measured thresholds + handoff carry-over
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { sha256Hex } from "../../src/core/canon";
import {
  activeStoreDayDecay,
  applyUsageBoost,
  MEMORY_RECALL_HALF_LIFE_DAYS,
  PINNED_SCORE_CAP,
  storeDayDecay,
  USAGE_BOOST_MAX,
  USAGE_BOOST_SATURATION_ACCESSES,
  usageBoost,
} from "../../src/core/memory/decay";
import {
  activeStoreDaysElapsed,
  applyMemoryDeltas,
  countStoreDays,
  forgetMemoryFacts,
  listTrash,
  markMemoryDead,
  markMemorySuperseded,
  memoryDbPath,
  memorySearch,
  memorySearchRanked,
  pruneMemoryFacts,
  rememberMemoryFact,
  replaceMemoryIndex,
  restoreFromTrash,
  sweepExpiredTrash,
  TRASH_RETENTION_DAYS,
  TRASH_RETENTION_MS,
  wipeMemoryBank,
} from "../../src/core/memory/store";
import {
  redirectSupersededMatches,
  resolveTerminalSuccessor,
  type SupersessionNode,
} from "../../src/core/memory/supersession";
import {
  addTodo,
  completeTodo,
  DEDUP_SIMILARITY_THRESHOLD,
  dropTodo,
  getTodo,
  listOpenTodos,
  SUPERSESSION_CANDIDATE_THRESHOLD,
  TODO_DUPLICATE_THRESHOLD,
} from "../../src/core/memory/todos";
import { createHandoff, resumeHandoff } from "../../src/core/memory/handoff";

const workspaces: string[] = [];
function makeWorkspace(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  workspaces.push(dir);
  return dir;
}

afterEach(() => {
  while (workspaces.length > 0) {
    const dir = workspaces.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows SQLite lock best-effort */
    }
  }
});

describe("Track D.1: true store-day decay clock & bounded usage boost", () => {
  test("activeStoreDayDecay halves at 30 active store-days and keeps storeDayDecay backward-compatible", () => {
    expect(MEMORY_RECALL_HALF_LIFE_DAYS).toBe(30);
    expect(activeStoreDayDecay(1, 0)).toBe(1);
    expect(activeStoreDayDecay(1, 30)).toBeCloseTo(0.5);
    expect(activeStoreDayDecay(1, 60)).toBeCloseTo(0.25);
    expect(activeStoreDayDecay(1, -5)).toBe(1);
    expect(activeStoreDayDecay(-1, 10)).toBe(0);
    expect(activeStoreDayDecay(Number.NaN, 10)).toBe(0);

    const now = Date.parse("2026-12-18T00:00:00Z");
    expect(storeDayDecay(1, now - 30 * 86_400_000, now)).toBeCloseTo(0.5);
  });

  test("dormant project does not decay on calendar time and hook captures do not advance clock", () => {
    const ws = makeWorkspace("hz-trackd-clock-");

    // Store initial user memory on 2026-01-01
    expect(
      rememberMemoryFact(ws, "architecture: event bus uses sqlite wal", "project", undefined, {
        source: "user",
        storedAt: "2026-01-01T10:00:00Z",
      }).ok,
    ).toBe(true);
    expect(countStoreDays(ws)).toBe(1);
    expect(activeStoreDaysElapsed(ws, "2026-01-01")).toBe(0);

    // Hook captures on future calendar days must NOT advance memory_store_days
    expect(
      rememberMemoryFact(ws, "hook capture: ran lint check", "project", undefined, {
        source: "hook",
        storedAt: "2026-06-15T10:00:00Z",
      }).ok,
    ).toBe(true);
    expect(
      rememberMemoryFact(ws, "hook capture: ran unit tests", "project", undefined, {
        source: "hook",
        storedAt: "2026-12-01T10:00:00Z",
      }).ok,
    ).toBe(true);
    expect(countStoreDays(ws)).toBe(1);
    expect(activeStoreDaysElapsed(ws, "2026-01-01")).toBe(0);

    // Non-hook stores on distinct future days DO advance the active store-day clock
    expect(
      rememberMemoryFact(ws, "deploy: canary runs on tuesdays", "project", undefined, {
        source: "agent",
        storedAt: "2026-12-10T10:00:00Z",
      }).ok,
    ).toBe(true);
    expect(
      rememberMemoryFact(ws, "deploy: rollback uses helm", "project", undefined, {
        source: "user",
        storedAt: "2026-12-11T10:00:00Z",
      }).ok,
    ).toBe(true);
    expect(countStoreDays(ws)).toBe(3);
    expect(activeStoreDaysElapsed(ws, "2026-01-01")).toBe(2);
    expect(activeStoreDaysElapsed(ws, "2026-12-10")).toBe(1);
    expect(activeStoreDaysElapsed(ws, "2026-12-11")).toBe(0);
  });

  test("bounded usageBoost caps at 0.1, saturates at 50 accesses, fades on store-day clock, never outranks pinned", () => {
    expect(USAGE_BOOST_MAX).toBe(0.1);
    expect(USAGE_BOOST_SATURATION_ACCESSES).toBe(50);
    expect(PINNED_SCORE_CAP).toBe(1.0);

    expect(usageBoost(0, 0)).toBe(0);
    expect(usageBoost(25, 0)).toBeCloseTo(0.05);
    expect(usageBoost(50, 0)).toBeCloseTo(0.1);
    expect(usageBoost(500, 0)).toBeCloseTo(0.1);
    expect(usageBoost(50, 30)).toBeCloseTo(0.05);

    // Boosted non-pinned memory is capped at 1.0 and never exceeds pinned cap
    expect(applyUsageBoost(0.98, 50, 0, { pinned: false })).toBeLessThanOrEqual(PINNED_SCORE_CAP);

    // End-to-end: pinned memory stays ranked above heavily-accessed non-pinned memory
    const ws = makeWorkspace("hz-trackd-pin-");
    rememberMemoryFact(ws, "pinned cache: redis ttl is 60s", "project", undefined, {
      pinned: true,
      storedAt: "2026-01-01T00:00:00Z",
    });
    rememberMemoryFact(ws, "volatile cache: redis ttl is 30s", "project", undefined, {
      pinned: false,
      storedAt: "2026-01-02T00:00:00Z",
    });
    const db = new Database(memoryDbPath(ws));
    try {
      db.query(`UPDATE memory_fact_meta SET access_count = 200 WHERE content_sha256 = ?`).run(
        sha256Hex("volatile cache: redis ttl is 30s"),
      );
    } finally {
      db.close();
    }

    const hits = memorySearchRanked(ws, "cache redis ttl", { rank: true });
    expect(hits[0]!.content).toBe("pinned cache: redis ttl is 60s");
  });
});

describe("Track D.2: transactional trash snapshots, restore & 30-day sweep", () => {
  test("delete snapshots full row (metadata + embedding) and restoreFromTrash restores searchable row", () => {
    const ws = makeWorkspace("hz-trackd-trash-");
    const embedding = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const deletedAt = Date.parse("2026-12-01T00:00:00Z");

    rememberMemoryFact(ws, "billing: stripe webhook secret rotates monthly", "project", undefined, {
      source: "user",
      storedAt: "2026-11-20T00:00:00Z",
      pinned: true,
      metadata: { tags: ["security", "billing"], edges: ["fact_01"] },
      embedding,
    });

    const forgot = forgetMemoryFacts(ws, {
      content: "billing: stripe webhook secret rotates monthly",
      reason: "delete",
      nowMs: deletedAt,
    });
    expect(forgot.deleted).toBe(1);
    expect(forgot.trashIds?.length).toBe(1);
    expect(memorySearch(ws, "stripe webhook")).toEqual([]);

    const trashed = listTrash(ws);
    expect(trashed.length).toBe(1);
    expect(trashed[0]!.content).toBe("billing: stripe webhook secret rotates monthly");
    expect(trashed[0]!.reason).toBe("delete");
    expect(trashed[0]!.deleted_at_ms).toBe(deletedAt);
    expect(trashed[0]!.expires_at_ms).toBe(deletedAt + TRASH_RETENTION_MS);
    expect(trashed[0]!.pinned).toBe(true);
    expect(trashed[0]!.metadata_json).toContain("security");
    expect(Array.from(trashed[0]!.embedding ?? [])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const restored = restoreFromTrash(ws, forgot.trashIds![0]!);
    expect(restored.restored).toBe(true);
    expect(listTrash(ws).length).toBe(0);
    expect(memorySearch(ws, "stripe webhook")).toContain(
      "billing: stripe webhook secret rotates monthly",
    );

    // Verify metadata + embedding blob survived round-trip into memory_fact_meta
    const db = new Database(memoryDbPath(ws));
    try {
      const meta = db
        .query(`SELECT pinned, metadata_json, embedding FROM memory_fact_meta WHERE content_sha256 = ?`)
        .get(sha256Hex("billing: stripe webhook secret rotates monthly")) as {
        pinned: number;
        metadata_json: string;
        embedding: Uint8Array;
      };
      expect(meta.pinned).toBe(1);
      expect(meta.metadata_json).toContain("billing");
      expect(Array.from(meta.embedding)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      db.close();
    }
  });

  test("prune, wipe, replace, and delta merge/delete snapshot to trash; 30-day sweep cleans expired rows", () => {
    const ws = makeWorkspace("hz-trackd-sweep-");
    const t0 = Date.parse("2026-11-01T00:00:00Z");

    rememberMemoryFact(ws, "alpha: keep me", "project", undefined, { storedAt: "2026-10-01T00:00:00Z" });
    rememberMemoryFact(ws, "beta: prune me", "project", undefined, { storedAt: "2026-10-02T00:00:00Z" });

    const pruned = pruneMemoryFacts(ws, (f) => f.content.includes("prune"), { nowMs: t0 });
    expect(pruned.pruned).toBe(1);
    expect(pruned.trashIds.length).toBe(1);

    const deltaRes = applyMemoryDeltas(
      ws,
      [
        {
          op: "SUPERSEDE",
          key: "alpha",
          text: "alpha: updated value",
          replaces: "alpha: keep me",
          reason: "merge",
        },
      ],
      { nowMs: t0 + 10 * 86_400_000 },
    );
    expect(deltaRes.superseded).toBe(1);
    expect(deltaRes.trashIds?.length).toBe(1);

    const wiped = wipeMemoryBank(ws, { nowMs: t0 + 20 * 86_400_000 });
    expect(wiped.wiped).toBe(1);

    replaceMemoryIndex(ws, ["fresh: fact"], "project", undefined, { nowMs: t0 + 20 * 86_400_000 });
    expect(listTrash(ws).length).toBe(3);

    // At t0 + 29 days: nothing expired yet
    expect(sweepExpiredTrash(ws, t0 + (TRASH_RETENTION_DAYS - 1) * 86_400_000).swept).toBe(0);
    // At t0 + 30 days: first pruned entry expires
    expect(sweepExpiredTrash(ws, t0 + TRASH_RETENTION_DAYS * 86_400_000).swept).toBe(1);
    expect(listTrash(ws).length).toBe(2);
    // At t0 + 60 days: all remaining entries expire
    expect(sweepExpiredTrash(ws, t0 + 60 * 86_400_000).swept).toBe(2);
    expect(listTrash(ws).length).toBe(0);
  });
});

describe("Track D.3: supersession terminal-successor redirect, cycle guard & matched_via", () => {
  test("resolveTerminalSuccessor walks chains, guards cycles/depth, and drops dead chains", () => {
    const nodes = new Map<string, SupersessionNode>([
      ["a", { id: "a", content: "v1", supersededBy: "b" }],
      ["b", { id: "b", content: "v2", supersededBy: "c" }],
      ["c", { id: "c", content: "v3" }],
      ["cyc1", { id: "cyc1", content: "c1", supersededBy: "cyc2" }],
      ["cyc2", { id: "cyc2", content: "c2", supersededBy: "cyc1" }],
      ["deadLeaf", { id: "deadLeaf", content: "gone", dead: true }],
      ["toDead", { id: "toDead", content: "old", supersededBy: "deadLeaf" }],
    ]);

    const res = resolveTerminalSuccessor("a", nodes);
    expect(res.dropped).toBe(false);
    expect(res.cycleDetected).toBe(false);
    expect(res.terminal?.id).toBe("c");
    expect(res.matched_via).toBe("a");
    expect(res.depth).toBe(2);

    const cyc = resolveTerminalSuccessor("cyc1", nodes);
    expect(cyc.cycleDetected).toBe(true);
    expect(cyc.dropped).toBe(true);
    expect(cyc.terminal).toBeNull();

    const deadRes = resolveTerminalSuccessor("toDead", nodes);
    expect(deadRes.dropped).toBe(true);
    expect(deadRes.terminal).toBeNull();

    const depthExceeded = resolveTerminalSuccessor("a", nodes, 1);
    expect(depthExceeded.cycleDetected).toBe(true);
    expect(depthExceeded.dropped).toBe(true);

    // Deduplication when terminal successor also matched
    const redirected = redirectSupersededMatches(
      [
        { id: "a", score: 0.8 },
        { id: "c", score: 0.9 },
        { id: "toDead", score: 1.0 },
      ],
      nodes,
    );
    expect(redirected.length).toBe(1);
    expect(redirected[0]!.node.id).toBe("c");
    expect(redirected[0]!.matched_via).toBeUndefined();
  });

  test("memorySearchRanked redirects superseded hits with matched_via and drops dead memories", () => {
    const ws = makeWorkspace("hz-trackd-sup-");
    const v1 = "legacy payment gateway uses stripe v1 token";
    const v2 = "current billing processor uses adyen checkout";
    const deadFact = "obsolete payment gateway dead record";

    rememberMemoryFact(ws, v1);
    rememberMemoryFact(ws, v2);
    rememberMemoryFact(ws, deadFact);

    markMemorySuperseded(ws, v1, v2);
    markMemoryDead(ws, deadFact);

    // Query matches v1 ("stripe v1") and deadFact ("payment gateway"), but NOT v2 directly
    const hits = memorySearchRanked(ws, "stripe v1", { rank: true });
    expect(hits.length).toBe(1);
    expect(hits[0]!.content).toBe(v2);
    expect(hits[0]!.matched_via).toBe(sha256Hex(v1));

    // Query matching deadFact must drop it
    const deadHits = memorySearchRanked(ws, "obsolete dead record", { rank: true });
    expect(deadHits).toEqual([]);
  });
});

describe("Track D.4: open_todos sidecar lifecycle, measured thresholds & handoff carry-over", () => {
  test("exports measured similarity thresholds", () => {
    expect(DEDUP_SIMILARITY_THRESHOLD).toBe(0.90);
    expect(SUPERSESSION_CANDIDATE_THRESHOLD).toBe(0.88);
    expect(TODO_DUPLICATE_THRESHOLD).toBe(0.97);
  });

  test("addTodo reports potential duplicates >= 0.97 without auto-merging; completeTodo and dropTodo enforce lifecycle", () => {
    const ws = makeWorkspace("hz-trackd-todos-");

    const first = addTodo(ws, "Refactor memory store-day decay clock tests", {
      branch: "feat/track-d",
      nowMs: 1000,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(first.potential_duplicates).toEqual([]);

    // Near-identical duplicate (>= 0.97) is reported but NOT auto-merged
    const dup = addTodo(ws, "Refactor memory store-day decay clock test", {
      branch: "feat/track-d",
      nowMs: 2000,
    });
    expect(dup.ok).toBe(true);
    if (!dup.ok) throw new Error("expected ok");
    expect(dup.potential_duplicates.length).toBe(1);
    expect(dup.potential_duplicates[0]!.id).toBe(first.todo.id);
    expect(dup.potential_duplicates[0]!.similarity).toBeGreaterThanOrEqual(TODO_DUPLICATE_THRESHOLD);
    expect(listOpenTodos(ws, { branch: "feat/track-d" }).length).toBe(2);

    // dropTodo requires non-empty reason
    const badDrop = dropTodo(ws, dup.todo.id, "   ");
    expect(badDrop.ok).toBe(false);
    if (!badDrop.ok) expect(badDrop.reason).toBe("reason_required");
    expect(listOpenTodos(ws, { branch: "feat/track-d" }).length).toBe(2);

    // dropTodo with reason closes it and records drop_reason
    const goodDrop = dropTodo(ws, dup.todo.id, "duplicate of first todo", { nowMs: 3000 });
    expect(goodDrop.ok).toBe(true);
    const droppedRow = getTodo(ws, dup.todo.id);
    expect(droppedRow?.status).toBe("dropped");
    expect(droppedRow?.closed_at).toBe(3000);
    expect(droppedRow?.drop_reason).toBe("duplicate of first todo");

    // completeTodo stamps closed_at
    const done = completeTodo(ws, first.todo.id, { nowMs: 4000 });
    expect(done.ok).toBe(true);
    const doneRow = getTodo(ws, first.todo.id);
    expect(doneRow?.status).toBe("completed");
    expect(doneRow?.closed_at).toBe(4000);
    expect(listOpenTodos(ws, { branch: "feat/track-d" })).toEqual([]);
  });

  test("handoff resume returns open_todos verbatim outside similarity ranking even when no handoff exists yet", () => {
    const ws = makeWorkspace("hz-trackd-handoff-");
    const branch = "feat/open-todos-carry";

    const added = addTodo(ws, "Verify 30-day trash sweep cron hook", { branch, nowMs: 100 });
    expect(added.ok).toBe(true);

    // Resume BEFORE any handoff exists on this branch
    const beforeHandoff = resumeHandoff(ws, { branch });
    expect(beforeHandoff.latest_handoff_id).toBeNull();
    expect(beforeHandoff.open_todos.length).toBe(1);
    expect(beforeHandoff.open_todos[0]!.text).toBe("Verify 30-day trash sweep cron hook");

    // Resume WITH a handoff and an unrelated similarity query: open_todos still returned verbatim
    createHandoff(ws, { summary: "Implemented SQLite WAL tuning" }, { branch, continues_from: null });
    const afterHandoff = resumeHandoff(ws, { branch, query: "SQLite WAL tuning" });
    expect(afterHandoff.latest_handoff_id).not.toBeNull();
    expect(afterHandoff.open_todos.length).toBe(1);
    expect(afterHandoff.open_todos[0]!.text).toBe("Verify 30-day trash sweep cron hook");
  });
});
