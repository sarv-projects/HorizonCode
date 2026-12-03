import { describe, expect, test } from "bun:test";
import { filterSessionRows } from "../../src/tui/interactive-session-picker";
import { AGENT_PROFILES, parseAgentProfile } from "../../src/tui/agent-config-modals";
import { createDeleteConfirmState } from "../../src/tui/session-preferences";

describe("Wave 25 interactive /sessions & /agent modals", () => {
  test("filterSessionRows filters by title/id/snippet and sorts pinned sessions first", () => {
    const rows = [
      { id: "s1", title: "Fix auth bug", createdAt: "2026-11-28T00:00:00Z", updatedAt: "2026-11-28T00:00:00Z" },
      { id: "s2", title: "Build website", createdAt: "2026-11-28T01:00:00Z", updatedAt: "2026-11-28T01:00:00Z" },
      { id: "s3", title: "Auth refactor", createdAt: "2026-11-28T02:00:00Z", updatedAt: "2026-11-28T02:00:00Z" },
    ];
    const all = filterSessionRows(rows, "", ["s3"]);
    expect(all.map((r) => r.id)).toEqual(["s3", "s1", "s2"]);

    const auth = filterSessionRows(rows, "auth", ["s3"]);
    expect(auth.map((r) => r.id)).toEqual(["s3", "s1"]);
  });

  test("2-press delete confirmation arms on first Ctrl+D and confirms on second", () => {
    const del = createDeleteConfirmState();
    expect(del.pressDelete("s2")).toBe("armed");
    expect(del.armedId()).toBe("s2");
    expect(del.pressDelete("s2")).toBe("confirmed");
    expect(del.armedId()).toBeUndefined();
  });

  test("AGENT_PROFILES exposes all 5 profiles and parseAgentProfile validates them", () => {
    expect(AGENT_PROFILES.map((p) => p.id)).toEqual(["default", "explore", "plan", "review", "never"]);
    expect(parseAgentProfile("plan")).toBe("plan");
    expect(parseAgentProfile("bogus")).toBeUndefined();
  });
});
