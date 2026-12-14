import { describe, expect, test } from "bun:test";
import {
  getConnectOptions,
  getModelModalOptions,
  getSlashPopupMatches,
  renderMarkdownBlock,
  renderStudioFrame,
  type StudioState,
} from "../../src/tui/studio-tui";
import { strip } from "../../src/tui/style";

function makeBaseState(): StudioState {
  return {
    version: "0.1.0",
    workspace: "/mnt/c/Users/Sonali/Desktop/projectwork/business_Dev/HorizonCode",
    branch: "main",
    kernelMode: "trusted",
    mcpCount: 3,
    planMode: false,
    model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    provider: "nvidia",
    effort: "high",
    input: "",
    busy: false,
    spinnerTick: 0,
    busyLabel: "Composing…",
    scrollOffset: 0,
    messages: [],
    slashIndex: 0,
    modal: { kind: "none" },
  };
}

describe("Wave 33.2 — HorizonCode Cursor-Inspired Studio TUI + Markdown Rendering", () => {
  test("renders clean Cursor-inspired header, rounded composer, teal identity, and 2-line footer", () => {
    const frame = renderStudioFrame(makeBaseState(), 120, 36, {});
    expect(frame).toContain("◆ HorizonCode");
    expect(frame).toContain("╭─");
    expect(frame).toContain("Ask HorizonCode anything…");
    expect(frame).toContain("Build · Guarded");
    expect(frame).toContain("nvidia/nemotron-3.5-super-vl-120b-a12b");
    expect(frame).toContain("3 MCP");
  });

  test("renderMarkdownBlock strips raw ** and backticks into styled bold, bullets, and code pills", () => {
    const lines = renderMarkdownBlock("**Code & file work**\n- Search with `grep` and `ast_search`\n```ts\nconst x = 1;\n```", 80);
    const plain = lines.map(strip).join("\n");
    expect(plain).toContain("Code & file work");
    expect(plain).not.toContain("**");
    expect(plain).toContain("• Search with");
    expect(plain).toContain("grep");
    expect(plain).not.toContain("`grep`");
    expect(plain).toContain("const x = 1;");
  });

  test("typing `/` renders floating rounded slash popup with HorizonCode teal selection highlight", () => {
    const state = makeBaseState();
    state.input = "/con";
    const hits = getSlashPopupMatches(state.input);
    expect(hits.some((h) => h.cmd === "/connect")).toBe(true);

    const frame = renderStudioFrame(state, 120, 36, {});
    expect(frame).toContain("/connect");
    expect(frame).toContain("\x1b[48;2;20;184;166m"); // HorizonCode teal highlight bar
  });

  test("Connect Provider modal shows green checkmark and $ENV_VAR badges; active chat renders cleanly", () => {
    const state = makeBaseState();
    state.modal = { kind: "connect", query: "", index: 0 };
    // Fuzzy query may hit adjacent catalog ids; nvidia itself must still resolve.
    expect(getConnectOptions("nvidia").some((p) => p.id === "nvidia")).toBe(true);
    const connectFrame = renderStudioFrame(state, 120, 36, { NVIDIA_API_KEY: "nvapi-test" });
    expect(connectFrame).toContain("Connect Provider");
    expect(connectFrame).toContain("✓");
    expect(connectFrame).toContain("$NVIDIA_API_KEY");

    const opts = getModelModalOptions("", new Set(["nvidia/nemotron-3.5-super-vl-120b-a12b"]), ["gpt-4o"], { env: { NVIDIA_API_KEY: "nvapi-test" } });
    expect(opts[0]?.id).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");

    const chat = makeBaseState();
    chat.messages.push({ role: "user", text: "hi, what all can u do?" });
    chat.messages.push({ role: "assistant", text: "**Ready**\n- Run `bun test`" });
    chat.busy = true;
    const chatFrame = renderStudioFrame(chat, 120, 36, {});
    expect(strip(chatFrame)).toContain("hi, what all can u do?");
    expect(strip(chatFrame)).not.toContain("**Ready**");
    expect(chatFrame).toContain("Composing…");
    expect(chatFrame).toContain("ctrl+c to stop");
  });
});
