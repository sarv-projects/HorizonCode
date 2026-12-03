import { describe, expect, test } from "bun:test";
import { createFramePlanRenderer } from "../../src/tui/frame-plan";
import { CURSOR_HIDE, CURSOR_SHOW, SYNC_BEGIN, SYNC_END } from "../../src/tui/live";

describe("TerminalFramePlan renderer (Wave 25)", () => {
  test("identical consecutive viewports emit zero bytes", () => {
    const r = createFramePlanRenderer();
    const first = r.render({ viewport: ["row A", "row B"] }, { sync: true });
    expect(first.output).toContain(SYNC_BEGIN);
    expect(first.output).toContain(CURSOR_HIDE);
    expect(first.output).toContain("row A\nrow B");
    expect(first.changedRows).toBe(2);

    const second = r.render({ viewport: ["row A", "row B"] }, { sync: true });
    expect(second.output).toBe("");
    expect(second.changedRows).toBe(0);
  });

  test("row-level diff only repaints changed viewport rows (zero repaint of steady group rows)", () => {
    const r = createFramePlanRenderer();
    r.render({ viewport: ["subagent 1: done", "subagent 2: running", "⠋ Thinking… 1s"] }, { sync: true });

    const tick2 = r.render(
      { viewport: ["subagent 1: done", "subagent 2: running", "⠙ Thinking… 2s"] },
      { sync: true },
    );
    expect(tick2.changedRows).toBe(1);
    expect(tick2.output).toContain("⠙ Thinking… 2s");
    expect(tick2.output).not.toContain("subagent 1: done");
    expect(tick2.output).not.toContain("subagent 2: running");
  });

  test("history batches are acknowledged monotonically and emitted at most once", () => {
    const r = createFramePlanRenderer();
    const f1 = r.render(
      { history: { id: 1, rows: ["committed line 1"], kind: "append" }, viewport: ["spinner 1"] },
      { sync: false },
    );
    expect(f1.ackHistoryId).toBe(1);
    expect(f1.output).toContain("committed line 1\n");
    expect(r.state().lastAckHistoryId).toBe(1);

    // Re-sending id 1 must NOT re-emit committed line 1
    const f2 = r.render(
      { history: { id: 1, rows: ["committed line 1"], kind: "append" }, viewport: ["spinner 2"] },
      { sync: false },
    );
    expect(f2.ackHistoryId).toBeUndefined();
    expect(f2.output).not.toContain("committed line 1");
    expect(f2.output).toContain("spinner 2");
  });

  test("uses CSI DL/IL interior row shift when sync is off without deleting row 0", () => {
    const r = createFramePlanRenderer();
    r.render({ viewport: ["header", "line 1", "line 2", "line 3"] }, { sync: false });

    // Shift interior rows 1..3 upward by 1 (row 0 stays untouched)
    const shifted = r.render(
      { viewport: ["header", "line 2", "line 3", "line 4"] },
      { sync: false, allowShift: true },
    );
    expect(shifted.usedShift).toBe(true);
    expect(shifted.output).toContain("\u001b[1M");
    expect(shifted.output).toContain("line 4");
    expect(shifted.output).not.toContain("header");
  });

  test("erase clears painted viewport and restores hardware cursor", () => {
    const r = createFramePlanRenderer();
    r.render({ viewport: ["line 1", "line 2"] }, { sync: true });
    expect(r.state().drawnLines).toBe(2);
    expect(r.state().cursorHidden).toBe(true);

    const cleared = r.erase();
    expect(cleared).toContain(CURSOR_SHOW);
    expect(r.state().drawnLines).toBe(0);
    expect(r.state().cursorHidden).toBe(false);
    expect(r.erase()).toBe("");
  });
});
