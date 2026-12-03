import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  loadModelPreferences,
  recordRecentModel,
  toggleFavoriteModel,
} from "../../src/tui/model-preferences";
import { createPromptStash } from "../../src/tui/prompt-stash";
import { BUILTIN_SLASH_REGISTRY } from "../../src/core/slash-registry";
import { candidates, formatLiveCompletionPopup } from "../../src/tui/completion";

describe("Wave 30 — OpenCode TUI Parity (Model Prefs, Prompt Stash, Slash Commands, Live Fuzzy Popup)", () => {
  test("model-preferences persists favorites and recent history to disk", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hz-prefs-"));
    const prefsFile = path.join(tmp, "model-prefs.json");
    try {
      expect(loadModelPreferences(prefsFile)).toEqual({ favorites: [], recent: [] });

      const t1 = toggleFavoriteModel("nvidia/nemotron-3.5-super-vl-120b-a12b", prefsFile);
      expect(t1.added).toBe(true);
      expect(t1.favorites).toEqual(["nvidia/nemotron-3.5-super-vl-120b-a12b"]);

      recordRecentModel("gpt-4o", prefsFile);
      recordRecentModel("nvidia/nemotron-3.5-super-vl-120b-a12b", prefsFile);

      const loaded = loadModelPreferences(prefsFile);
      expect(loaded.favorites).toEqual(["nvidia/nemotron-3.5-super-vl-120b-a12b"]);
      expect(loaded.recent).toEqual(["nvidia/nemotron-3.5-super-vl-120b-a12b", "gpt-4o"]);

      const t2 = toggleFavoriteModel("nvidia/nemotron-3.5-super-vl-120b-a12b", prefsFile);
      expect(t2.added).toBe(false);
      expect(t2.favorites).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("prompt-stash supports push, list, pop, and clear", () => {
    const stash = createPromptStash(5);
    stash.push("refactor auth middleware");
    stash.push("add unit tests for parser");
    expect(stash.size()).toBe(2);
    expect(stash.list()[0]?.text).toBe("add unit tests for parser");

    const popped = stash.pop();
    expect(popped?.text).toBe("add unit tests for parser");
    expect(stash.size()).toBe(1);
    expect(stash.clear()).toBe(1);
    expect(stash.size()).toBe(0);
  });

  test("fuzzy slash completion and OpenCode left-rail live popup render cleanly", () => {
    const ctx = { workspace: process.cwd(), commands: BUILTIN_SLASH_REGISTRY.map((c) => c.name) };
    const { hits } = candidates("/mdl", ctx);
    expect(hits).toContain("/model");

    const rows = formatLiveCompletionPopup(
      [
        { cmd: "/model", description: "Switch active model" },
        { cmd: "/connect", description: "Connect AI provider" },
      ],
      0,
      8,
      72,
    );
    expect(rows.length).toBe(3);
    expect(rows[0]).toContain("┃");
    expect(rows[0]).toContain("/model");
    expect(rows[1]).toContain("/connect");
  });

  test("/effort, /variant, and /stash are registered in BUILTIN_SLASH_REGISTRY", () => {
    const names = new Set(BUILTIN_SLASH_REGISTRY.map((c) => c.name));
    expect(names.has("effort")).toBe(true);
    expect(names.has("variant")).toBe(true);
    expect(names.has("stash")).toBe(true);
    expect(names.has("connect")).toBe(true);
  });
});
