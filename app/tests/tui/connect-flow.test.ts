import { describe, expect, test } from "bun:test";
import { BUILTIN_SLASH_REGISTRY } from "../../src/core/slash-registry";
import { FULLSCREEN_DEFERRED_SLASH_NAMES } from "../../src/tui/slash-dispatch";
import { findWizardProvider, WIZARD_PROVIDERS } from "../../src/tui/onboarding-wizard";

describe("In-TUI /connect flow & provider wizard (Wave 22)", () => {
  test("findWizardProvider resolves nvidia, openai, anthropic, google, groq, openrouter, ollama", () => {
    const nv = findWizardProvider("nvidia");
    expect(nv).toBeDefined();
    expect(nv?.envVar).toBe("NVIDIA_API_KEY");
    expect(nv?.defaultModel).toContain("nemotron");

    expect(findWizardProvider("openai")?.envVar).toBe("OPENAI_API_KEY");
    expect(findWizardProvider("anthropic")?.envVar).toBe("ANTHROPIC_API_KEY");
    expect(findWizardProvider("groq")?.envVar).toBe("GROQ_API_KEY");
    expect(findWizardProvider("openrouter")?.envVar).toBe("OPENROUTER_API_KEY");
    expect(findWizardProvider("ollama")?.envVar).toBe("OLLAMA_HOST");
    expect(WIZARD_PROVIDERS.length).toBeGreaterThanOrEqual(7);
  });

  test("/connect is registered in BUILTIN_SLASH_REGISTRY and FULLSCREEN_DEFERRED_SLASH_NAMES", () => {
    expect(BUILTIN_SLASH_REGISTRY.some((c) => c.name === "connect")).toBe(true);
    expect((FULLSCREEN_DEFERRED_SLASH_NAMES as readonly string[]).includes("connect")).toBe(true);
  });
});
