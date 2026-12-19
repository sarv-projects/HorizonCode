import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BUILTIN_SLASH_REGISTRY } from "../../src/core/slash-registry";
import { strip } from "../../src/tui/style";
import {
  renderStudioFrame,
  STUDIO_SUPPORTED_SLASH_COMMANDS,
  studioPalette,
  type StudioState,
} from "../../src/tui/studio-tui";
import {
  activeStudioThemeId,
  compileStudioTheme,
  listStudioThemes,
  loadCustomStudioThemes,
  parseStudioThemeJson,
  resetActiveStudioTheme,
  setActiveStudioTheme,
  STUDIO_THEME_PRESETS,
} from "../../src/tui/themes";
import {
  applyMentionSelection,
  buildTimelineEntries,
  collectMentionItems,
  createVimComposerState,
  extractMentionQuery,
  filterMentionItems,
  handleVimComposerKey,
  parseUnifiedDiff,
  searchTranscriptMessages,
} from "../../src/tui/tui-powerups";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeBaseState(overrides: Partial<StudioState> = {}): StudioState {
  return {
    version: "0.1.0",
    workspace: "/tmp/demo-repo",
    branch: "main",
    kernelMode: "trusted",
    mcpCount: 2,
    planMode: false,
    model: "claude-sonnet-4-6",
    provider: "anthropic",
    effort: "medium",
    input: "",
    busy: false,
    spinnerTick: 0,
    busyLabel: "Composing…",
    scrollOffset: 0,
    messages: [
      { role: "user", text: "Fix the auth bug in login.ts" },
      { role: "assistant", text: "I inspected `login.ts` and patched the PKCE state validation." },
      { role: "user", text: "Now add a unit test for the timeout case" },
      { role: "assistant", text: "Added timeout coverage in `login.test.ts` and verified 12/12 passing." },
    ],
    slashIndex: 0,
    modal: { kind: "none" },
    ...overrides,
  };
}

afterEach(() => {
  resetActiveStudioTheme();
  while (tmpDirs.length > 0) {
    try {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race
    }
  }
});

describe("36+ JSON Themes Engine", () => {
  test("ships 34+ named JSON theme presets plus 4 base modes", () => {
    expect(STUDIO_THEME_PRESETS.length).toBeGreaterThanOrEqual(34);
    const all = listStudioThemes();
    expect(all.length).toBeGreaterThanOrEqual(38);
    expect(all.some((t) => t.id === "tokyonight")).toBe(true);
    expect(all.some((t) => t.id === "dracula")).toBe(true);
    expect(all.some((t) => t.id === "catppuccin")).toBe(true);
    expect(all.some((t) => t.id === "gruvbox")).toBe(true);
    expect(all.some((t) => t.id === "rosepine")).toBe(true);
  });

  test("compiles named theme into 24-bit ANSI palette and respects NO_COLOR", () => {
    expect(setActiveStudioTheme("dracula")).toBe(true);
    expect(activeStudioThemeId()).toBe("dracula");
    const pal = studioPalette({ COLORTERM: "truecolor" }, true);
    expect(pal.BG_CANVAS).toBe("\x1b[48;2;40;42;54m");
    expect(pal.FG_TEAL).toBe("\x1b[38;2;189;147;249m");

    // NO_COLOR still disables all ANSI escapes
    const noColor = studioPalette({ NO_COLOR: "1", COLORTERM: "truecolor" }, true);
    expect(noColor.BG_CANVAS).toBe("");
    expect(noColor.FG_TEAL).toBe("");
  });

  test("parses OpenCode JSON schema and loads custom user/workspace themes", () => {
    const ws = makeTempDir("hz-theme-ws-");
    const themeDir = path.join(ws, ".hz", "themes");
    fs.mkdirSync(themeDir, { recursive: true });
    fs.writeFileSync(
      path.join(themeDir, "custom-sunset.json"),
      JSON.stringify({
        name: "Custom Sunset",
        id: "custom-sunset",
        dark: {
          palette: {
            neutral: "#18121e",
            ink: "#f5e6e8",
            primary: "#ff6b6b",
            accent: "#ffd166",
            success: "#06d6a0",
            warning: "#ffd166",
          },
        },
      }),
      "utf8",
    );
    const loaded = loadCustomStudioThemes({ workspace: ws, home: ws });
    expect(loaded.length).toBe(1);
    expect(loaded[0]?.id).toBe("custom-sunset");
    const compiled = compileStudioTheme(loaded[0]!);
    expect(compiled.BG_CANVAS).toBe("\x1b[48;2;24;18;30m");
    expect(setActiveStudioTheme("custom-sunset", { workspace: ws })).toBe(true);
    expect(studioPalette({ COLORTERM: "truecolor" }, true).BG_CANVAS).toBe("\x1b[48;2;24;18;30m");

    const bad = parseStudioThemeJson({ foo: "bar" }, "bad");
    expect(bad).toBeNull();
  });
});

describe("Unified @ Mention Popup", () => {
  test("extracts @query, collects files + skills + MCP servers, ranks and applies selection", () => {
    const ws = makeTempDir("hz-mention-ws-");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "auth.ts"), "export const ok = true;\n", "utf8");
    fs.mkdirSync(path.join(ws, ".hz", "skills", "security-audit"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".hz", "skills", "security-audit", "SKILL.md"), "# Audit\n", "utf8");

    expect(extractMentionQuery("review @au")).toEqual({ start: 7, query: "au" });
    expect(extractMentionQuery("/model @foo")).toBeNull();
    expect(extractMentionQuery("hello world")).toBeNull();

    const items = collectMentionItems({
      workspace: ws,
      home: ws,
      mcpServers: { github: { command: "npx", tools: ["create_issue"] } },
    });
    expect(items.some((i) => i.kind === "file" && i.label === "src/auth.ts")).toBe(true);
    expect(items.some((i) => i.kind === "skill" && i.label === "security-audit")).toBe(true);
    expect(items.some((i) => i.kind === "mcp" && i.label === "github:create_issue")).toBe(true);

    const hits = filterMentionItems(items, "auth");
    expect(hits[0]?.label).toBe("src/auth.ts");
    expect(applyMentionSelection("inspect @au", hits[0]!)).toBe("inspect @src/auth.ts ");

    const frame = strip(
      renderStudioFrame(
        makeBaseState({
          input: "inspect @au",
          mentionItems: items,
          mentionIndex: 0,
        }),
        110,
        32,
      ),
    );
    expect(frame).toContain("[file]");
    expect(frame).toContain("@src/auth.ts");
  });
});

describe("Composer Vim Mode (/vim)", () => {
  test("handles INSERT -> NORMAL motions, deletes, and re-entering INSERT", () => {
    let text = "hello world";
    let vim = createVimComposerState(true);
    vim.cursor = text.length;

    // Esc -> NORMAL
    let res = handleVimComposerKey(text, vim, { name: "escape" });
    expect(res.state.mode).toBe("normal");
    expect(res.state.cursor).toBe(text.length - 1);
    vim = res.state;

    // 0 -> start of line
    res = handleVimComposerKey(text, vim, { sequence: "0" });
    expect(res.state.cursor).toBe(0);
    vim = res.state;

    // w -> start of "world"
    res = handleVimComposerKey(text, vim, { sequence: "w" });
    expect(res.state.cursor).toBe(6);
    vim = res.state;

    // dw -> delete "world"
    res = handleVimComposerKey(text, vim, { sequence: "d" });
    vim = res.state;
    res = handleVimComposerKey(text, vim, { sequence: "w" });
    expect(res.text).toBe("hello ");
    text = res.text;
    vim = res.state;

    // dd -> clear line
    res = handleVimComposerKey(text, vim, { sequence: "d" });
    vim = res.state;
    res = handleVimComposerKey(text, vim, { sequence: "d" });
    expect(res.text).toBe("");
    text = res.text;
    vim = res.state;

    // i -> INSERT and type "hi"
    res = handleVimComposerKey(text, vim, { sequence: "i" });
    expect(res.state.mode).toBe("insert");
    res = handleVimComposerKey(res.text, res.state, { sequence: "hi" });
    expect(res.text).toBe("hi");

    const frame = strip(renderStudioFrame(makeBaseState({ vim: { enabled: true, mode: "normal", cursor: 0 } }), 110, 32));
    expect(frame).toContain("[VIM NORMAL]");
  });
});

describe("Interactive /diff, /timeline, /find, /import modals & slash registry", () => {
  test("registers new commands in slash-registry and Studio supported set", () => {
    const names = new Set(BUILTIN_SLASH_REGISTRY.map((r) => r.name));
    for (const cmd of ["vim", "diff", "timeline", "find", "import"]) {
      expect(names.has(cmd)).toBe(true);
      expect(STUDIO_SUPPORTED_SLASH_COMMANDS.has(cmd)).toBe(true);
    }
  });

  test("parses unified diffs and renders /diff modal with file tree and hunks", () => {
    const raw = `diff --git a/src/app.ts b/src/app.ts
index 111..222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,2 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
`;
    const files = parseUnifiedDiff(raw, "git");
    expect(files.length).toBe(1);
    expect(files[0]?.path).toBe("src/app.ts");
    expect(files[0]?.additions).toBe(2);
    expect(files[0]?.deletions).toBe(1);

    const frame = strip(
      renderStudioFrame(
        makeBaseState({ modal: { kind: "diff", files, fileIndex: 0, hunkScroll: 0 } }),
        110,
        32,
      ),
    );
    expect(frame).toContain("Workspace Diff");
    expect(frame).toContain("src/app.ts");
    expect(frame).toContain("+const c = 4;");
  });

  test("builds and renders /timeline, /find, and /import modals cleanly", () => {
    const base = makeBaseState();
    const timeline = buildTimelineEntries(base.messages);
    expect(timeline.length).toBe(2);
    expect(timeline[0]?.turnNumber).toBe(1);

    const tlFrame = strip(
      renderStudioFrame(
        makeBaseState({ modal: { kind: "timeline", entries: timeline, index: 1 } }),
        110,
        32,
      ),
    );
    expect(tlFrame).toContain("Timeline");
    expect(tlFrame).toContain("#1 Fix the auth bug");
    expect(tlFrame).toContain("rewind");

    const matches = searchTranscriptMessages(base.messages, "PKCE");
    expect(matches.length).toBe(1);
    const findFrame = strip(
      renderStudioFrame(
        makeBaseState({ modal: { kind: "find", query: "PKCE", index: 0 } }),
        110,
        32,
      ),
    );
    expect(findFrame).toContain("Find in Transcript");
    expect(findFrame).toContain("PKCE state validation");

    const importFrame = strip(
      renderStudioFrame(
        makeBaseState({
          modal: {
            kind: "import",
            items: [
              {
                id: "claude-code:rules:CLAUDE.md",
                source: "claude-code",
                kind: "rules",
                sourcePath: "/tmp/CLAUDE.md",
                label: "Claude Code rules (CLAUDE.md)",
                detail: "Import CLAUDE.md into AGENTS.md",
              },
            ],
            selected: new Set([0]),
            index: 0,
          },
        }),
        110,
        32,
      ),
    );
    expect(importFrame).toContain("Import External Agent Configs");
    expect(importFrame).toContain("[x] Claude Code rules");
    expect(importFrame).toContain("claude-code/rules");
  });
});
