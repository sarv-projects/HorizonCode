import { describe, expect, test } from "bun:test";
import { allCatalogProviders, resolveAnyProvider } from "../../src/core/provider-presets";
import { connectedPickerModels } from "../../src/tui/interactive-model-picker";
import { findWizardProvider } from "../../src/tui/onboarding-wizard";
import { getConnectOptions, getModelModalOptions } from "../../src/tui/studio-tui";

describe("Wave 26: /connect shows all models.dev providers; /model shows connected only", () => {
  test("allCatalogProviders & Studio /connect expose >200 models.dev providers with popular 30 first", () => {
    const all = allCatalogProviders();
    expect(all.length).toBeGreaterThan(200);
    expect(all[0]?.popular).toBe(true);
    expect(all.some((p) => !p.popular)).toBe(true);
    expect(resolveAnyProvider("ovhcloud")).toBeDefined();
    expect(findWizardProvider("ovhcloud")).toBeDefined();
    expect(getConnectOptions("").length).toBeGreaterThan(200);
  });

  test("connectedPickerModels & Studio /model return ONLY models from connected providers (NVIDIA NIM)", () => {
    const none = connectedPickerModels({}, "mock");
    expect(none.length).toBe(0);

    const nvidiaOnly = connectedPickerModels({ NVIDIA_API_KEY: "nvapi-test" }, "nvidia");
    // Catalog churns; keep a floor that still proves the NIM list is non-trivial.
    expect(nvidiaOnly.length).toBeGreaterThanOrEqual(20);
    expect(nvidiaOnly.every((m) => (m.wizardProviderId ?? m.provider) === "nvidia")).toBe(true);
    expect(nvidiaOnly.some((m) => m.id === "nvidia/nemotron-3.5-super-vl-120b-a12b")).toBe(true);

    const studioNvidia = getModelModalOptions("", new Set(), [], {
      env: { NVIDIA_API_KEY: "nvapi-test" },
      currentProvider: "nvidia",
    });
    expect(studioNvidia.length).toBeGreaterThanOrEqual(20);
    expect(studioNvidia.every((m) => (m.wizardProviderId ?? m.provider) === "nvidia")).toBe(true);

    const dsOnly = connectedPickerModels({ DEEPSEEK_API_KEY: "sk-ds" }, "mock");
    expect(dsOnly.length).toBeGreaterThanOrEqual(4);
    expect(dsOnly.every((m) => (m.wizardProviderId ?? m.provider) === "deepseek")).toBe(true);
  });
});
