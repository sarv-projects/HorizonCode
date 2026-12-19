---
title: Models & Providers
description: Connect LLM providers, switch models interactively, configure thinking effort, and use mock mode for offline testing.
---

HorizonCode is provider-agnostic and ships with **8 built-in adapters** (`anthropic`, `openai`, `azure-openai`, `google`, `google-vertex`, `bedrock` including Bedrock Mantle, `openrouter`, and `ollama`) plus **33 curated OpenAI-compatible presets** (including NVIDIA NIM, Groq, DeepSeek, Fireworks, Together, xAI, `byteplus`, and `volcengine`), as well as a gated mock provider (`HZ_ALLOW_MOCK_PROVIDER=1`) for deterministic offline demos and tests.

## Connecting a Provider

You can connect providers either interactively or via environment variables:

- **In the TUI**: Run `/connect` (or press `Ctrl+A` inside `/model`) to select a provider and save your API key.
- **Via Environment Variables**: Export the provider's standard credentials before launching HorizonCode (for example `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AZURE_OPENAI_API_KEY` + `AZURE_OPENAI_ENDPOINT`, `GEMINI_API_KEY`, `GOOGLE_VERTEX_PROJECT` + `GOOGLE_VERTEX_LOCATION`, `AWS_ACCESS_KEY_ID` + `AWS_REGION` / `BEDROCK_MANTLE_API_KEY`, `OPENROUTER_API_KEY`, `OLLAMA_HOST`, `NVIDIA_API_KEY`, `GROQ_API_KEY`, `BYTEPLUS_API_KEY`, or `VOLCENGINE_API_KEY`).

## Switching Models

### Interactive Picker

Run `/model` in the TUI:

- **Default scope (`connected only`)**: Shows models from providers that already have credentials configured.
- **All providers (`Tab`)**: Browse the full catalog, inspect context/thinking capabilities, and see `no key` badges for unconnected providers.
- **Favorites (`Ctrl+F`)**: Pin frequently used models to the top of the list.

### CLI & Environment Overrides

You can override the model or provider at startup:

```bash
# Override via environment
HZ_MODEL=minimaxai/minimax-m3.1-flash bun run app/src/main.ts

# Run with the built-in mock provider (gated for offline demos/tests)
HZ_ALLOW_MOCK_PROVIDER=1 bun run app/src/main.ts --mock -p "Explain the agent loop"
```

When `HZ_ALLOW_MOCK_PROVIDER=1` and `--mock` are passed, HorizonCode automatically selects the mock provider and `mock-1` model even if `HZ_MODEL` is set in your shell environment.

## Thinking Effort & Provider Quirks

HorizonCode tracks per-provider capabilities and adapts requests automatically:

- **Thinking / Reasoning Models**: Models tagged `[thinking]` in the picker support configurable reasoning effort (`minimal`, `low`, `medium`, `high`, or `auto`).
- **Provider Quirks**: HorizonCode automatically applies compatibility shims per provider (such as `ensure_system_first`, `trim_tool_call_ids`, and `disable_strict_tools`) so tool calling stays reliable across OpenAI, Anthropic, Gemini, NVIDIA NIM, OpenRouter, Groq, and local OpenAI-compatible endpoints.
