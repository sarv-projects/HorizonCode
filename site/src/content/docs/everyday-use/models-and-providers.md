---
title: Models & Providers
description: Connect LLM providers, switch models interactively, configure thinking effort, and use mock mode for offline testing.
---

HorizonCode is provider-agnostic and ships with a catalog of models across major inference providers, plus a built-in mock provider for deterministic local testing.

## Connecting a Provider

You can connect providers either interactively or via environment variables:

- **In the TUI**: Run `/connect` (or press `Ctrl+A` inside `/model`) to select a provider and save your API key.
- **Via Environment Variables**: Export the provider's standard API key before launching HorizonCode (for example `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `NVIDIA_API_KEY`, or `GROQ_API_KEY`).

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

# Run with the built-in mock provider (no API key required)
bun run app/src/main.ts --mock -p "Explain the agent loop"
```

When `--mock` is passed, HorizonCode automatically selects the mock provider and `mock-1` model even if `HZ_MODEL` is set in your shell environment.

## Thinking Effort & Provider Quirks

HorizonCode tracks per-provider capabilities and adapts requests automatically:

- **Thinking / Reasoning Models**: Models tagged `[thinking]` in the picker support configurable reasoning effort (`minimal`, `low`, `medium`, `high`, or `auto`).
- **Provider Quirks**: HorizonCode automatically applies compatibility shims per provider (such as `ensure_system_first`, `trim_tool_call_ids`, and `disable_strict_tools`) so tool calling stays reliable across OpenAI, Anthropic, Gemini, NVIDIA NIM, OpenRouter, Groq, and local OpenAI-compatible endpoints.
