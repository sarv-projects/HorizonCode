import { describe, expect, test } from "bun:test";
import { resolveProviderConnectMethods } from "../../src/core/auth/builtin-oauth";
import {
  formatContextWindow,
  formatModelCapabilityStrip,
  freePickerModels,
  normalizeModalities,
} from "../../src/tui/interactive-model-picker";
import {
  getConnectOptions,
  getModelModalOptions,
  renderStudioFrame,
  resolveModelModalScope,
  type StudioState,
} from "../../src/tui/studio-tui";
import { strip } from "../../src/tui/style";

function makeBaseState(): StudioState {
  return {
    version: "0.1.0",
    workspace: "C:\\Users\\Sonali\\Desktop\\projectwork\\business_Dev\\HorizonCode",
    branch: "main",
    kernelMode: "trusted",
    mcpCount: 2,
    planMode: false,
    model: "gpt-4o",
    provider: "mock",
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

describe("Studio TUI — Popular/Services /connect, OAuth methods, capability strip, Free models & popups", () => {
  test("/connect modal renders Popular and Services section headers across 230+ providers", () => {
    const all = getConnectOptions("");
    expect(all.some((p) => p.popular)).toBe(true);
    expect(all.some((p) => !p.popular)).toBe(true);

    const state = makeBaseState();
    state.modal = { kind: "connect", query: "", index: 0 };
    const topFrame = strip(renderStudioFrame(state, 120, 36, {}));
    expect(topFrame).toContain("Popular");

    // Scroll into Services section
    const firstServiceIdx = all.findIndex((p) => !p.popular);
    state.modal = { kind: "connect", query: "", index: firstServiceIdx };
    const servicesFrame = strip(renderStudioFrame(state, 120, 36, {}));
    expect(servicesFrame).toContain("Services");
  });

  test("built-in OAuth/device methods resolve for GitHub Copilot, OpenCode Free, and PKCE providers", () => {
    const copilotMethods = resolveProviderConnectMethods(
      { id: "github-copilot", name: "GitHub Copilot", envVar: "GITHUB_TOKEN" },
      { env: {} },
    );
    expect(copilotMethods[0]?.kind).toBe("device");
    expect(copilotMethods[0]?.ready).toBe(true);
    expect(copilotMethods.some((m) => m.kind === "key")).toBe(true);

    const opencodeMethods = resolveProviderConnectMethods(
      { id: "opencode", name: "OpenCode", envVar: "OPENCODE_API_KEY" },
      { env: {} },
    );
    expect(opencodeMethods.some((m) => m.kind === "free" && m.ready)).toBe(true);
    expect(opencodeMethods.some((m) => m.kind === "key")).toBe(true);

    const googleMethods = resolveProviderConnectMethods(
      { id: "google", name: "Google Gemini", envVar: "GEMINI_API_KEY" },
      { env: { HZ_GOOGLE_OAUTH_CLIENT_ID: "test-client-id" } },
    );
    expect(googleMethods[0]?.kind).toBe("pkce");
    expect(googleMethods[0]?.ready).toBe(true);
  });

  test("/connect method chooser and OAuth device-code popups render cleanly", () => {
    const copilot = getConnectOptions("github-copilot").find((p) => p.id === "github-copilot")!;
    const state = makeBaseState();
    state.modal = { kind: "connect", query: "", index: 0, choosingMethodFor: copilot, methodIndex: 0 };
    const chooserFrame = strip(renderStudioFrame(state, 120, 36, {}));
    expect(chooserFrame).toContain("Connect GitHub Copilot");
    expect(chooserFrame).toContain("Sign in with GitHub Copilot");
    expect(chooserFrame).toContain("Enter API key ($GITHUB_TOKEN)");

    const deviceMethod = resolveProviderConnectMethods(copilot, { env: {} })[0]!;
    state.modal = {
      kind: "connect",
      query: "",
      index: 0,
      oauthPending: {
        provider: copilot,
        method: deviceMethod,
        url: "https://github.com/login/device",
        userCode: "ABCD-1234",
        status: "Authorize in browser, waiting for confirmation…",
      },
    };
    const oauthFrame = strip(renderStudioFrame(state, 120, 36, {}));
    expect(oauthFrame).toContain("ABCD-1234");
    expect(oauthFrame).toContain("https://github.com/login/device");
  });

  test("/model modal renders capability/context strip and auto-shows OpenCode Free models when disconnected", () => {
    expect(formatContextWindow(200000)).toBe("200K");
    expect(formatContextWindow(1048576)).toBe("1M");
    expect(normalizeModalities(["text", "image/jpeg", "image/png", "video/mp4"])).toEqual(["Text", "Image", "Video"]);
    expect(
      formatModelCapabilityStrip({
        provider: "opencode",
        providerName: "OpenCode",
        id: "big-pickle",
        name: "Big Pickle",
        description: "200k ctx",
        contextWindow: 200000,
        modalities: ["Text", "Image"],
        supportsThinking: true,
        isFree: true,
      }),
    ).toBe("Text, Image · 200K · Reasoning · Free");

    const free = freePickerModels({});
    expect(free.length).toBeGreaterThan(5);
    expect(free.some((m) => m.id === "big-pickle")).toBe(true);

    // When no provider is configured, scope resolves to "free"
    expect(resolveModelModalScope({ env: {}, currentProvider: "mock" })).toBe("free");
    const freeOpts = getModelModalOptions("", new Set(), [], { env: {}, currentProvider: "mock" });
    expect(freeOpts.length).toBeGreaterThan(0);

    const state = makeBaseState();
    state.modal = { kind: "model", query: "", index: 0, favorites: new Set(), recent: [], scope: "free" };
    const modelFrame = strip(renderStudioFrame(state, 120, 36, {}));
    expect(modelFrame).toContain("Free models");
    expect(modelFrame).toContain("Connect a provider for access to more models");
    expect(modelFrame).toContain("Text");
    expect(modelFrame).toContain("Free");
  });

  test("generic interactive picker popup renders cleanly for /theme, /mode, /agent, /effort, /sessions", () => {
    const state = makeBaseState();
    state.modal = {
      kind: "picker",
      title: "Theme",
      subtitle: "Choose TUI theme",
      query: "",
      index: 0,
      items: [
        { id: "dark", label: "dark", detail: "HorizonCode dark canvas", active: true },
        { id: "light", label: "light", detail: "light slate canvas" },
      ],
    };
    const frame = strip(renderStudioFrame(state, 120, 36, {}));
    expect(frame).toContain("Theme");
    expect(frame).toContain("HorizonCode dark canvas");
    expect(frame).toContain("enter select");
  });
});
