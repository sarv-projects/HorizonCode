import { describe, expect, test } from "bun:test";
import { Readable, Writable } from "node:stream";
import {
  CURATED_MODELS,
  isModelProviderConfigured,
  runInteractiveModelPicker,
} from "../../src/tui/interactive-model-picker";
import { filterModelOptions } from "../../src/tui/model-picker-nav";

const noopOut = () =>
  new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });

describe("Wave 23 interactive fuzzy /model picker & provider auto-connect", () => {
  test("CURATED_MODELS includes NVIDIA Nemotron 3.5 Super VL and keeps gpt-4o at index 0", () => {
    expect(CURATED_MODELS[0]?.id).toBe("gpt-4o");
    const nemotron = CURATED_MODELS.find((m) => m.id === "nvidia/nemotron-3.5-super-vl-120b-a12b");
    expect(nemotron).toBeDefined();
    expect(nemotron?.provider).toBe("nvidia");
    expect(nemotron?.envVar).toBe("NVIDIA_API_KEY");

    const fuzzyHits = filterModelOptions(
      CURATED_MODELS,
      "nemotron",
      (m) => `${m.name} ${m.id} ${m.providerName} ${m.provider}`,
    );
    expect(fuzzyHits.length).toBeGreaterThan(0);
    expect(fuzzyHits[0]?.id).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");
  });

  test("isModelProviderConfigured distinguishes nvidia, groq, openrouter, and keyless ollama", () => {
    const nvidia = CURATED_MODELS.find((m) => m.provider === "nvidia")!;
    const groq = CURATED_MODELS.find((m) => m.wizardProviderId === "groq")!;
    const ollama = CURATED_MODELS.find((m) => m.provider === "ollama")!;

    expect(isModelProviderConfigured(ollama, new Set(), {})).toBe(false);
    expect(isModelProviderConfigured(ollama, new Set(), { OLLAMA_HOST: "http://127.0.0.1:11434" })).toBe(true);
    expect(isModelProviderConfigured(nvidia, new Set(), {})).toBe(false);
    expect(isModelProviderConfigured(nvidia, new Set(["nvidia"]), { NVIDIA_API_KEY: "nvapi-test" })).toBe(true);
    expect(isModelProviderConfigured(groq, new Set(["openai"]), { OPENAI_API_KEY: "sk-test" })).toBe(false);
    expect(isModelProviderConfigured(groq, new Set(), { GROQ_API_KEY: "gsk_test" })).toBe(true);
  });

  test("selecting an unconnected provider triggers auto-connect bridge and live connectProvider hot-swap", async () => {
    const nemotronIdx = CURATED_MODELS.findIndex((m) => m.id === "nvidia/nemotron-3.5-super-vl-120b-a12b") + 1;
    expect(nemotronIdx).toBeGreaterThan(0);

    let connectCalls: Array<{ provider: string; model?: string; envVar?: string }> = [];
    let wizardRequestedProvider: string | undefined;

    const fakeRuntime: any = {
      model: "mock-1",
      providerName: "mock",
      connectProvider: (provider: string, opts?: { model?: string; envVar?: string }) => {
        connectCalls.push({ provider, model: opts?.model, envVar: opts?.envVar });
        fakeRuntime.providerName = provider;
        fakeRuntime.model = opts?.model ?? fakeRuntime.model;
        return { provider, model: fakeRuntime.model };
      },
      setModel: (m: string) => m,
    };

    const notices: string[] = [];
    const res = await runInteractiveModelPicker(
      fakeRuntime,
      { notice: (m) => notices.push(m) },
      {
        stdin: Readable.from([`${nemotronIdx}\n`]),
        stdout: noopOut(),
        env: {},
        autoConnect: true,
        runConnect: async (opts) => {
          wizardRequestedProvider = opts?.providerId;
          return {
            configured: true,
            provider: "nvidia",
            envVar: "NVIDIA_API_KEY",
            defaultModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
            savedPath: "/tmp/env",
          };
        },
      },
    );

    expect(wizardRequestedProvider).toBe("nvidia");
    expect(res.switched).toBe(true);
    expect(res.connected).toBe(true);
    expect(res.provider).toBe("nvidia");
    expect(res.model).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");
    expect(connectCalls.length).toBe(1);
    expect(connectCalls[0]?.provider).toBe("nvidia");
    expect(connectCalls[0]?.model).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");
  });

  test("selecting a configured different provider hot-swaps live off mock without re-prompting", async () => {
    const nemotronIdx = CURATED_MODELS.findIndex((m) => m.id === "nvidia/nemotron-3.5-super-vl-120b-a12b") + 1;
    let wizardCalled = false;
    let swappedTo = "";

    const fakeRuntime: any = {
      model: "mock-1",
      providerName: "mock",
      connectProvider: (provider: string, opts?: { model?: string }) => {
        swappedTo = `${provider}:${opts?.model}`;
        return { provider, model: opts?.model ?? "" };
      },
      setModel: (m: string) => m,
    };

    const res = await runInteractiveModelPicker(
      fakeRuntime,
      { notice: () => {} },
      {
        stdin: Readable.from([`${nemotronIdx}\n`]),
        stdout: noopOut(),
        env: { NVIDIA_API_KEY: "nvapi-live-key" },
        autoConnect: true,
        runConnect: async () => {
          wizardCalled = true;
          return { configured: false };
        },
      },
    );

    expect(wizardCalled).toBe(false);
    expect(res.switched).toBe(true);
    expect(swappedTo).toBe("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b");
  });
});
