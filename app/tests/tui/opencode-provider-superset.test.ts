import { describe, expect, test } from "bun:test";
import {
  findProviderPreset,
  isProviderPresetConfigured,
  PROVIDER_PRESETS,
} from "../../src/core/provider-presets";
import { allPickerModels, isModelProviderConfigured } from "../../src/tui/interactive-model-picker";
import { findWizardProvider, WIZARD_PROVIDERS } from "../../src/tui/onboarding-wizard";

describe("Wave 23 OpenCode-superset provider & model catalog", () => {
  test("PROVIDER_PRESETS covers >= 30 providers including all OpenCode providers and aliases", () => {
    expect(PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(30);
    for (const id of [
      "openai", "anthropic", "openrouter", "groq", "google", "nvidia", "ollama",
      "deepseek", "xai", "mistral", "togetherai", "fireworks-ai", "cerebras",
      "deepinfra", "moonshotai", "alibaba", "minimax", "zai", "venice",
      "cohere", "perplexity", "baseten", "sambanova", "huggingface",
      "digitalocean", "vercel", "meta", "opencode", "github-copilot",
    ]) {
      const p = findProviderPreset(id);
      expect(p).toBeDefined();
      expect(p?.baseUrl.startsWith("http")).toBe(true);
    }
    expect(findProviderPreset("grok")?.id).toBe("xai");
    expect(findProviderPreset("kimi")?.id).toBe("moonshotai");
    expect(findProviderPreset("qwen")?.id).toBe("alibaba");
    expect(findProviderPreset("hf")?.id).toBe("huggingface");
    expect(findProviderPreset("nim")?.id).toBe("nvidia");
  });

  test("WIZARD_PROVIDERS & findWizardProvider expose all 30 providers for /connect and hzcode login", () => {
    expect(WIZARD_PROVIDERS.length).toBe(PROVIDER_PRESETS.length);
    expect(findWizardProvider("deepseek")?.envVar).toBe("DEEPSEEK_API_KEY");
    expect(findWizardProvider("grok")?.envVar).toBe("XAI_API_KEY");
    expect(findWizardProvider("kimi")?.envVar).toBe("MOONSHOT_API_KEY");
    expect(findWizardProvider("mistral")?.envVar).toBe("MISTRAL_API_KEY");
  });

  test("allPickerModels merges curated + 30 presets + models.dev snapshot (>500 models)", () => {
    const models = allPickerModels();
    expect(models.length).toBeGreaterThan(500);
    expect(models[0]?.id).toBe("gpt-4o");
    expect(models.some((m) => m.id === "nvidia/nemotron-3.5-super-vl-120b-a12b")).toBe(true);
    expect(models.some((m) => m.wizardProviderId === "deepseek")).toBe(true);
    expect(models.some((m) => m.wizardProviderId === "xai")).toBe(true);
    expect(models.some((m) => m.wizardProviderId === "openrouter")).toBe(true);
  });

  test("isModelProviderConfigured checks provider-specific env vars without leaking OPENAI_API_KEY", () => {
    const deepseekPreset = findProviderPreset("deepseek")!;
    expect(isProviderPresetConfigured(deepseekPreset, { OPENAI_API_KEY: "sk-test" })).toBe(false);
    expect(isProviderPresetConfigured(deepseekPreset, { DEEPSEEK_API_KEY: "sk-ds" })).toBe(true);

    const dsModel = allPickerModels().find((m) => m.wizardProviderId === "deepseek")!;
    expect(isModelProviderConfigured(dsModel, new Set(["openai"]), { OPENAI_API_KEY: "sk-test" })).toBe(false);
    expect(isModelProviderConfigured(dsModel, new Set(["openai"]), { DEEPSEEK_API_KEY: "sk-ds" })).toBe(true);
  });
});
