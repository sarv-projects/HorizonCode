import { describe, expect, test } from "bun:test";
import { EventTypes } from "../src/contracts";
import {
  InstructionBlobStore,
  computeInstructionDelta,
  hashInstructionContent,
} from "../src/core/instruction-blob";

describe("instruction-blob content addressing and deltas", () => {
  test("EventTypes exposes hz.session.instructions.updated", () => {
    expect(EventTypes.sessionInstructionsUpdated).toBe("hz.session.instructions.updated");
  });

  test("deduplicates identical instruction blobs by SHA-256 digest", () => {
    const store = new InstructionBlobStore();
    const first = store.put("You are HorizonCode.");
    const second = store.put("You are HorizonCode.");
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(first.record.digest).toBe(hashInstructionContent("You are HorizonCode."));
    expect(store.size()).toBe(1);
    expect(store.get(first.record.digest)?.content).toBe("You are HorizonCode.");
  });

  test("returns null delta when snapshot content is unchanged regardless of input order", () => {
    const store = new InstructionBlobStore();
    const a = store.snapshot([
      { key: "agents:repo", kind: "agents", content: "Follow AGENTS.md" },
      { key: "system:core", kind: "system", content: "Core rules" },
    ]).snapshot;
    const b = store.snapshot([
      { key: "system:core", kind: "system", content: "Core rules" },
      { key: "agents:repo", kind: "agents", content: "Follow AGENTS.md" },
    ]).snapshot;

    expect(a.snapshotDigest).toBe(b.snapshotDigest);
    expect(computeInstructionDelta(a, b)).toBeNull();
  });

  test("computes minimal added, updated, and removed value deltas", () => {
    const store = new InstructionBlobStore();
    const s1 = store.snapshot([
      { key: "system:core", kind: "system", content: "Core v1" },
      { key: "agents:repo", kind: "agents", content: "Repo v1" },
      { key: "mcp:github", kind: "mcp", content: "GitHub MCP v1" },
    ]).snapshot;

    const initialDelta = computeInstructionDelta(null, s1);
    expect(initialDelta).not.toBeNull();
    expect(initialDelta!.previousSnapshotDigest).toBeNull();
    expect(initialDelta!.added.map((s) => s.key)).toEqual([
      "agents:repo",
      "mcp:github",
      "system:core",
    ]);
    expect(initialDelta!.updated).toEqual([]);
    expect(initialDelta!.removed).toEqual([]);

    const s2 = store.snapshot([
      { key: "system:core", kind: "system", content: "Core v1" },
      { key: "agents:repo", kind: "agents", content: "Repo v2" },
      { key: "skill:audit", kind: "skill", content: "Audit rules" },
    ]).snapshot;

    const delta = computeInstructionDelta(s1, s2);
    expect(delta).not.toBeNull();
    expect(delta!.previousSnapshotDigest).toBe(s1.snapshotDigest);
    expect(delta!.snapshotDigest).toBe(s2.snapshotDigest);
    expect(delta!.added.map((s) => s.key)).toEqual(["skill:audit"]);
    expect(delta!.updated.map((s) => s.key)).toEqual(["agents:repo"]);
    expect(delta!.updated[0].previousDigest).toBe(hashInstructionContent("Repo v1"));
    expect(delta!.updated[0].digest).toBe(hashInstructionContent("Repo v2"));
    expect(delta!.removed).toEqual(["mcp:github"]);
  });
});
