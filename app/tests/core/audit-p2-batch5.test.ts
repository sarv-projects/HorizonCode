import { describe, expect, test } from "bun:test";
import {
  MAX_OUTPUT_COLUMNS,
  StreamingOutputBuffer,
  formatBoundedOutput,
} from "../../src/tools/streaming-output";
import {
  editNotebookCell,
  parseNotebook,
  renderNotebookForRead,
  serializeNotebook,
} from "../../src/tools/notebook-codec";
import {
  IDLE_COMPACTION_CACHE_LEAD_MS,
  closedPrefixIndex,
  hasKeepMark,
} from "../../src/core/compaction-closed-prefix";
import { DateCwdReminderInjector } from "../../src/core/date-cwd-reminder";
import { COUPLED_AT, planParallelBatches } from "../../src/core/auto-parallel-planner";

describe("Audit P2 Batch 5 coding tools, compaction & planner regression suite", () => {
  test("streaming-output: enforces 60/25/15 middle-elision, 512-col cap, split-CRLF, and pre-spill secret scrub", () => {
    const fakeSecret = "sk-ant-api03-" + "Z".repeat(48);
    const wide = "x".repeat(MAX_OUTPUT_COLUMNS + 100);
    const big = `HEADER ${fakeSecret}\n${wide}\n` + "middle-line\n".repeat(400) + "TAIL_END\n";

    const res = formatBoundedOutput(big, { maxBytes: 1024 });
    expect(res.truncated).toBe(true);
    expect(res.droppedBytes).toBeGreaterThan(0);
    expect(res.linesTruncated).toBeGreaterThan(0);
    expect(res.text).toContain("bytes elided");
    expect(res.text).toContain("TAIL_END");
    expect(res.text).not.toContain("sk-ant-api03-ZZZZ");

    const buf = new StreamingOutputBuffer();
    buf.push("line1\r");
    buf.push("\nline2\r\n");
    const out = buf.finalize({ maxBytes: 1024 });
    expect(out.text).toBe("line1\nline2\n");
    expect(out.droppedBytes).toBe(0);
  });

  test("notebook-codec: parses, renders, edits by id/index, and round-trips .ipynb JSON", () => {
    const raw = JSON.stringify({
      cells: [
        { cell_type: "markdown", id: "c0", metadata: {}, source: ["# Title\n"] },
        { cell_type: "code", id: "c1", metadata: {}, execution_count: 3, outputs: [{ text: "old" }], source: ["x = 1\n"] },
      ],
      metadata: { kernelspec: { name: "python3" } },
      nbformat: 4,
      nbformat_minor: 5,
    });
    const doc = parseNotebook(raw);
    expect(renderNotebookForRead(doc)).toContain("cell[1] (code id=c1 exec=3)");

    const edited = editNotebookCell(doc, "c1", "x = 2\nprint(x)\n", { clearOutputs: true });
    expect(edited.cells[1]?.source).toEqual(["x = 2\n", "print(x)\n"]);
    expect(edited.cells[1]?.outputs).toEqual([]);
    expect(edited.cells[1]?.execution_count).toBeNull();

    const reparsed = parseNotebook(serializeNotebook(edited));
    expect(reparsed.cells).toHaveLength(2);
    expect(reparsed.cells[0]?.id).toBe("c0");
  });

  test("compaction-closed-prefix: prevents splitting between assistant toolCalls and tool results", () => {
    expect(IDLE_COMPACTION_CACHE_LEAD_MS).toBe(5_000);
    expect(hasKeepMark("Remember this rule @smol")).toBe(true);
    expect(hasKeepMark("normal prompt")).toBe(false);

    const msgs = [
      { role: "user", content: "start" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "t1", content: "file body" },
      { role: "assistant", content: "done" },
    ];
    // Attempting to cut at index 2 (on the tool result) walks back to index 1 (its assistant tool call).
    expect(closedPrefixIndex(msgs, 2)).toBe(1);
    expect(closedPrefixIndex(msgs, 3)).toBe(3);
  });

  test("DateCwdReminderInjector: emits delta only when date or cwd changes", () => {
    const inj = new DateCwdReminderInjector();
    const d1 = new Date(2026, 11, 20, 10, 0, 0);
    const d2 = new Date(2026, 11, 21, 9, 0, 0);

    expect(inj.check("/repo/a", d1)).toBeUndefined();
    expect(inj.check("/repo/a", d1)).toBeUndefined();
    const cwdDelta = inj.check("/repo/b", d1);
    expect(cwdDelta).toContain("Working directory changed to: /repo/b");
    expect(cwdDelta).not.toContain("Date changed");

    const dateDelta = inj.check("/repo/b", d2);
    expect(dateDelta).toContain("Date changed to: 2026-12-21");
  });

  test("auto-parallel-planner: groups coupled/hazard tasks and separates disjoint tasks", () => {
    expect(COUPLED_AT).toBe(0.35);
    const plan = planParallelBatches([
      { id: "t1", writes: ["src/a.ts"] },
      { id: "t2", reads: ["src/a.ts"], writes: ["src/b.ts"] },
      { id: "t3", reads: ["src/c.ts"], writes: ["src/d.ts"] },
    ]);
    expect(plan.groups).toEqual([["t1", "t2"], ["t3"]]);
  });
});
