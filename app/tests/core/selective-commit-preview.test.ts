/**
 * selective-commit-preview.test.ts — read-only would-commit preview over the
 * change journal (ruling **1288**). Attribution rule: a file is agent-only
 * when the current on-disk sha equals the last journal entry's afterSha256;
 * any later foreign edit makes it mixed (never would-commit).
 */
import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../../src/contracts";
import type { ChangeEntry } from "../../src/tools/change-journal";
import {
  formatSelectiveCommitPreview,
  previewSelectiveCommit,
} from "../../src/core/selective-commit-preview";

function entry(over: Partial<ChangeEntry>): ChangeEntry {
  return {
    at: 1,
    sessionId: "s1",
    path: "/ws/src/a.ts",
    rel: "src/a.ts",
    before: "line one\nline two\n",
    afterSha256: sha256Hex("line one\nCHANGED\n"),
    tool: "edit",
    ...over,
  };
}

const reader = (map: Record<string, string | null>) => (p: string): string | null =>
  p in map ? map[p] : null;

describe("selective commit preview (1288)", () => {
  test("agent-only file: hunks attributed, would-commit", () => {
    const current = "line one\nCHANGED\nline three\n";
    // last entry afterSha matches current (single entry wrote exactly current)
    const e = entry({ afterSha256: sha256Hex(current) });
    const preview = previewSelectiveCommit([e], reader({ "/ws/src/a.ts": current }));
    expect(preview.files).toHaveLength(1);
    const f = preview.files[0]!;
    expect(f.status).toBe("agent-only");
    expect(f.wouldCommit).toBe(true);
    expect(f.hunks.length).toBeGreaterThan(0);
    const added = f.hunks.flatMap((h) => h.lines).filter((l) => l.kind === "add").map((l) => l.text);
    expect(added).toContain("CHANGED");
    expect(added).toContain("line three");
    expect(preview.wouldCommitCount).toBe(1);
  });

  test("foreign edit after agent change: mixed, never would-commit", () => {
    const e = entry({}); // afterSha = sha("line one\nCHANGED\n")
    const current = "line one\nCHANGED\nFOREIGN\n";
    const preview = previewSelectiveCommit([e], reader({ "/ws/src/a.ts": current }));
    const f = preview.files[0]!;
    expect(f.status).toBe("mixed");
    expect(f.wouldCommit).toBe(false);
    expect(f.reason).toContain("after");
  });

  test("created file (before null) attributes all lines to the agent", () => {
    const current = "brand\nnew\n";
    const e = entry({ before: null, afterSha256: sha256Hex(current) });
    const preview = previewSelectiveCommit([e], reader({ "/ws/src/a.ts": current }));
    const f = preview.files[0]!;
    expect(f.status).toBe("agent-only");
    expect(f.created).toBe(true);
    expect(f.hunks.flatMap((h) => h.lines).filter((l) => l.kind === "add")).toHaveLength(2);
  });

  test("non-restorable preimage is unattributable", () => {
    const e = entry({ before: null, nonRestorable: true, afterSha256: sha256Hex("x\n") });
    const preview = previewSelectiveCommit([e], reader({ "/ws/src/a.ts": "x\n" }));
    const f = preview.files[0]!;
    expect(f.status).toBe("unattributable");
    expect(f.wouldCommit).toBe(false);
  });

  test("missing on disk is unattributable", () => {
    const preview = previewSelectiveCommit([entry({})], reader({}));
    expect(preview.files[0]?.status).toBe("unattributable");
    expect(preview.files[0]?.reason).toContain("missing");
  });

  test("net-zero change (edit reverted) would-commit nothing", () => {
    const current = "line one\nline two\n";
    const e = entry({ afterSha256: sha256Hex(current) });
    const preview = previewSelectiveCommit([e], reader({ "/ws/src/a.ts": current }));
    const f = preview.files[0]!;
    expect(f.status).toBe("agent-only");
    expect(f.wouldCommit).toBe(false);
    expect(f.hunks).toEqual([]);
  });

  test("multiple entries collapse to earliest baseline + last sha", () => {
    const current = "line one\nFINAL\n";
    const e1 = entry({ at: 1 });
    const e2 = entry({ at: 2, before: "line one\nCHANGED\n", afterSha256: sha256Hex(current) });
    const preview = previewSelectiveCommit([e1, e2], reader({ "/ws/src/a.ts": current }));
    const f = preview.files[0]!;
    expect(f.wouldCommit).toBe(true);
    const dels = f.hunks.flatMap((h) => h.lines).filter((l) => l.kind === "del").map((l) => l.text);
    expect(dels).toEqual(["line two"]);
  });

  test("format renders per-file status lines and the would-commit count", () => {
    const current = "line one\nCHANGED\n";
    const e = entry({});
    const preview = previewSelectiveCommit([e], reader({ "/ws/src/a.ts": current }));
    const text = formatSelectiveCommitPreview(preview);
    expect(text).toContain("src/a.ts");
    expect(text).toContain("agent-only");
    expect(text).toContain("would commit: 1");
  });

  test("agent-deleted file (write-to-empty journal, missing on disk) is a deletion pin (1309)", () => {
    const e = entry({ afterSha256: sha256Hex(""), tool: "write" });
    const preview = previewSelectiveCommit([e], reader({}));
    const f = preview.files[0]!;
    expect(f.status).toBe("agent-only");
    expect(f.deleted).toBe(true);
    expect(f.wouldCommit).toBe(true);
    const dels = f.hunks.flatMap((h) => h.lines).filter((l) => l.kind === "del").map((l) => l.text);
    expect(dels).toContain("line two");
  });

  test("foreign-deleted file (last sha not empty) stays unattributable (1309)", () => {
    const preview = previewSelectiveCommit([entry({})], reader({}));
    expect(preview.files[0]?.status).toBe("unattributable");
    expect(preview.files[0]?.deleted).toBeFalsy();
  });

  test("created-then-deleted file would-commit nothing (1309)", () => {
    const e = entry({ before: null, afterSha256: sha256Hex(""), tool: "write" });
    const preview = previewSelectiveCommit([e], reader({}));
    const f = preview.files[0]!;
    expect(f.status).toBe("agent-only");
    expect(f.wouldCommit).toBe(false);
    expect(f.deleted).toBeFalsy();
  });

  test("empty journal previews empty", () => {
    const preview = previewSelectiveCommit([], reader({}));
    expect(preview.files).toEqual([]);
    expect(preview.wouldCommitCount).toBe(0);
    expect(formatSelectiveCommitPreview(preview)).toContain("no agent changes");
  });
});
