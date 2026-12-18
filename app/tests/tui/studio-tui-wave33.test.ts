import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "bun:test";
import {
  getConnectOptions,
  getModelModalOptions,
  getSlashPopupMatches,
  renderMarkdownBlock,
  renderStudioFrame,
  runStudioTui,
  shortWorkspace,
  studioPalette,
  type StudioState,
} from "../../src/tui/studio-tui";
import { setThemeMode, strip } from "../../src/tui/style";

afterEach(() => setThemeMode("auto"));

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

    // Unimplemented commands must not appear in Studio's slash popup
    const allHits = getSlashPopupMatches("/");
    expect(allHits.some((h) => h.cmd === "/doctor")).toBe(false);
    expect(allHits.some((h) => h.cmd === "/compact")).toBe(false);

    const frame = renderStudioFrame(state, 120, 36, { COLORTERM: "truecolor" });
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

  test("Studio TUI respects NO_COLOR, themeMode(), Windows shortWorkspace, and question modal", () => {
    // Windows path must not get a bogus leading `/`
    expect(shortWorkspace("C:\\Users\\Sonali\\Desktop\\projectwork\\business_Dev\\HorizonCode", "main")).toBe(
      "C:/Users/…/business_Dev/HorizonCode · main",
    );
    expect(shortWorkspace("/mnt/c/Users/Sonali/Desktop/HorizonCode")).toBe("/mnt/c/…/Desktop/HorizonCode");

    // NO_COLOR disables all ANSI color codes
    const noColorPal = studioPalette({ NO_COLOR: "1" });
    expect(noColorPal.BG_CANVAS).toBe("");
    expect(noColorPal.FG_TEAL).toBe("");
    const plainFrame = renderStudioFrame(makeBaseState(), 100, 24, { NO_COLOR: "1" });
    expect(plainFrame).not.toContain("\x1b[48;2;");
    expect(plainFrame).not.toContain("\x1b[38;2;");

    // Basic terminal without truecolor falls back cleanly without 24-bit RGB escapes
    const basicFrame = renderStudioFrame(makeBaseState(), 100, 24, { TERM: "xterm" });
    expect(basicFrame).not.toContain("\x1b[48;2;");
    expect(basicFrame).not.toContain("\x1b[38;2;");

    // themeMode switches visibly between dark, light, and mono on truecolor terminals
    setThemeMode("dark");
    const darkBg = studioPalette({ COLORTERM: "truecolor" }).BG_CANVAS;
    setThemeMode("light");
    const lightBg = studioPalette({ COLORTERM: "truecolor" }).BG_CANVAS;
    setThemeMode("mono");
    const monoBg = studioPalette({ COLORTERM: "truecolor" }).BG_CANVAS;
    expect(darkBg).not.toBe(lightBg);
    expect(monoBg).toBe("");

    // Question modal renders cleanly for ask_user
    setThemeMode("dark");
    const qState = makeBaseState();
    qState.modal = { kind: "question", title: "Clarification Requested", lines: ["Pick an option:"], input: "1" };
    const qFrame = renderStudioFrame(qState, 100, 24, {});
    expect(strip(qFrame)).toContain("Clarification Requested");
    expect(strip(qFrame)).toContain("Pick an option:");
  });

  test("A-37: Studio TUI header and /status reflect live kernelMode transitions mid-session", async () => {
    let mode = "trusted";
    const stdin = new PassThrough();
    const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number };
    stdout.columns = 120;
    stdout.rows = 36;
    const chunks: string[] = [];
    stdout.on("data", (d) => chunks.push(String(d)));

    const mockRuntime = {
      sessionId: "sess-a37-live-mode",
      model: "mock-model",
      providerName: "mock",
      get kernelMode() {
        return mode;
      },
      send: async () => ({ text: "ok", aborted: false }),
      abort: () => {},
      close: async () => {},
      setApprovalHandler: () => {},
      setAskUserHandler: () => {},
    } as unknown as Parameters<typeof runStudioTui>[0];

    const runPromise = runStudioTui(mockRuntime, {
      version: "0.1.0",
      workspace: "/tmp/ws",
      stdin,
      stdout,
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(strip(chunks.join(""))).toContain("kernel trusted");

    // Simulate mid-session kernel fallback to untrusted
    mode = "untrusted";
    chunks.length = 0;
    stdin.write("/status\r");
    await new Promise((r) => setTimeout(r, 40));
    const afterStatus = strip(chunks.join(""));
    expect(afterStatus).toContain("kernel untrusted");
    expect(afterStatus).not.toContain("kernel trusted");

    stdin.write("/quit\r");
    await runPromise;
  });
});
