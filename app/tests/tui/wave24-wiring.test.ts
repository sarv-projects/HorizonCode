import { describe, expect, test } from "bun:test";
import { BUILTIN_SLASH_REGISTRY, builtinSlashCommandNames } from "../../src/core/slash-registry";
import { FULLSCREEN_DEFERRED_SLASH_NAMES } from "../../src/tui/slash-dispatch";
import { createLeaderKeybindMachine } from "../../src/tui/leader-keybind";
import { createThemePreviewController } from "../../src/tui/interactive-theme-picker";
import { sortSessionsWithPins } from "../../src/tui/session-preferences";

describe("Wave 24 TUI wiring (theme picker, leader keybinds, session pins, slash registry)", () => {
  test("BUILTIN_SLASH_REGISTRY & FULLSCREEN_DEFERRED_SLASH_NAMES include effort/variant/mcp/agent/config/stash/themes", () => {
    const names = new Set(builtinSlashCommandNames());
    for (const cmd of ["effort", "variant", "mcp", "agent", "config", "stash", "themes", "connect"]) {
      expect(names.has(cmd)).toBe(true);
      expect((FULLSCREEN_DEFERRED_SLASH_NAMES as readonly string[]).includes(cmd)).toBe(true);
    }
    expect(BUILTIN_SLASH_REGISTRY.some((r) => r.name === "theme" && r.aliases?.includes("themes"))).toBe(true);
  });

  test("leader keybind machine dispatches direct chords (ctrl+p, ctrl+t) and ctrl+x leader chords", () => {
    const m = createLeaderKeybindMachine();
    expect(m.feed({ name: "p", ctrl: true }, 100)).toBe("command.palette.show");
    expect(m.feed({ name: "t", ctrl: true }, 200)).toBe("variant.cycle");
    expect(m.feed({ name: "x", ctrl: true }, 300)).toBe("leader-armed");
    expect(m.feed({ name: "m" }, 400)).toBe("model.list");
    expect(m.feed({ name: "x", ctrl: true }, 500)).toBe("leader-armed");
    expect(m.feed({ name: "t" }, 600)).toBe("theme.switch");
  });

  test("theme preview controller previews on move and reverts on cancel", () => {
    const applied: string[] = [];
    const ctrl = createThemePreviewController("dark", (t) => applied.push(t));
    expect(ctrl.move(1)).toBe("light");
    expect(ctrl.cancel()).toBe("dark");
    expect(applied).toEqual(["light", "dark"]);
  });

  test("sortSessionsWithPins places pinned sessions first in pin order", () => {
    const sorted = sortSessionsWithPins([{ id: "a" }, { id: "b" }, { id: "c" }], ["c", "a"]);
    expect(sorted.map((s) => s.id)).toEqual(["c", "a", "b"]);
  });
});
