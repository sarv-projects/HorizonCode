import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createThemePreviewController } from "../../src/tui/interactive-theme-picker";
import {
  createDeleteConfirmState,
  loadSessionPreferences,
  sortSessionsWithPins,
  togglePinnedSession,
} from "../../src/tui/session-preferences";
import { createMcpToggleController } from "../../src/tui/interactive-mcp-picker";
import {
  applyAgentProfile,
  currentAgentProfile,
  formatAgentProfileList,
  formatConfigSummary,
  parseAgentProfile,
} from "../../src/tui/agent-config-modals";
import { BUILTIN_SLASH_REGISTRY } from "../../src/core/slash-registry";
import type { ThemeMode } from "../../src/tui/style";

describe("Wave 31 — OpenCode Modals Parity (Theme Preview, Session Pins/Delete, MCP Toggle, Agent & Config)", () => {
  test("ThemePreviewController previews live on move and reverts cleanly on cancel", () => {
    const applied: ThemeMode[] = [];
    const ctrl = createThemePreviewController("dark", (m) => applied.push(m));
    expect(ctrl.current()).toBe("dark");

    expect(ctrl.move(1)).toBe("light");
    expect(applied).toEqual(["light"]);

    expect(ctrl.move(1)).toBe("auto");
    expect(applied).toEqual(["light", "auto"]);

    // Esc reverts to initial
    expect(ctrl.cancel()).toBe("dark");
    expect(applied[applied.length - 1]).toBe("dark");

    // Move + Enter confirms
    ctrl.move(1);
    expect(ctrl.confirm()).toBe("light");
    expect(applied[applied.length - 1]).toBe("light");
  });

  test("session-preferences persists pins, sorts pinned first, and enforces 2-press delete confirmation", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hz-sess-prefs-"));
    const prefsFile = path.join(tmp, "session-prefs.json");
    try {
      expect(loadSessionPreferences(prefsFile).pinned).toEqual([]);
      const p1 = togglePinnedSession("sess-2", prefsFile);
      expect(p1.isPinned).toBe(true);
      expect(p1.pinned).toEqual(["sess-2"]);

      const sorted = sortSessionsWithPins([{ id: "sess-1" }, { id: "sess-2" }, { id: "sess-3" }], p1.pinned);
      expect(sorted.map((s) => s.id)).toEqual(["sess-2", "sess-1", "sess-3"]);

      const del = createDeleteConfirmState();
      expect(del.pressDelete("sess-1")).toBe("armed");
      expect(del.armedId()).toBe("sess-1");
      del.reset();
      expect(del.armedId()).toBeUndefined();
      expect(del.pressDelete("sess-1")).toBe("armed");
      expect(del.pressDelete("sess-1")).toBe("confirmed");
      expect(del.armedId()).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("McpToggleController toggles servers with Space and tracks changed rows", () => {
    const ctrl = createMcpToggleController([
      { name: "github", transport: "stdio", enabled: true },
      { name: "postgres", transport: "http", enabled: false },
    ]);
    ctrl.toggleSelected();
    expect(ctrl.rows()[0]?.enabled).toBe(false);
    expect(ctrl.changedRows().map((r) => r.name)).toEqual(["github"]);

    ctrl.move(1);
    ctrl.toggleSelected();
    expect(ctrl.rows()[1]?.enabled).toBe(true);
    expect(ctrl.changedRows().map((r) => r.name)).toEqual(["github", "postgres"]);
  });

  test("Agent profile and Config summary helpers work cleanly and slash commands are registered", () => {
    const env: Record<string, string | undefined> = {};
    expect(currentAgentProfile(env)).toBe("default");
    expect(parseAgentProfile("EXPLORE")).toBe("explore");
    applyAgentProfile("explore", env);
    expect(currentAgentProfile(env)).toBe("explore");
    expect(formatAgentProfileList("explore")).toContain("* explore");

    const cfgText = formatConfigSummary({
      provider: "nvidia",
      model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      effort: "high",
      theme: "dark",
      agentProfile: "explore",
      effectHostMode: "require",
      workspace: "/repo",
      configPath: "~/.hzcode/config.json",
      mcpCount: 2,
    });
    expect(cfgText).toContain("nvidia/nemotron-3.5-super-vl-120b-a12b");
    expect(cfgText).toContain("mcp servers   2");

    const names = new Set(BUILTIN_SLASH_REGISTRY.map((c) => c.name));
    expect(names.has("mcp")).toBe(true);
    expect(names.has("agent")).toBe(true);
    expect(names.has("config")).toBe(true);
  });
});
