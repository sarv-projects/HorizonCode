---
title: Models & Providers
description: Connect LLM providers, switch models interactively, configure thinking effort, and run local Ollama models.
---

HorizonCode is provider-agnostic and ships with **8 built-in adapters** (`anthropic`, `openai`, `azure-openai`, `google`, `google-vertex`, `bedrock` including Bedrock Mantle, `openrouter`, and `ollama`) plus **33 curated OpenAI-compatible presets** (including NVIDIA NIM, Groq, DeepSeek, Fireworks, Together, xAI, `byteplus`, and `volcengine`).

## Connecting a Provider

You can connect providers either interactively or via environment variables:

- **In the TUI**: Run `/connect` (or press `Ctrl+A` inside `/model`) to select a provider and save your API key or OAuth token in your OS keyring.
- **Via CLI**: Run `hzcode login` from any terminal.
- **Via Environment Variables**: Export the provider's standard credentials before launching HorizonCode (for example `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AZURE_OPENAI_API_KEY` + `AZURE_OPENAI_ENDPOINT`, `GEMINI_API_KEY`, `GOOGLE_VERTEX_PROJECT` + `GOOGLE_VERTEX_LOCATION`, `AWS_ACCESS_KEY_ID` + `AWS_REGION` / `BEDROCK_MANTLE_API_KEY`, `OPENROUTER_API_KEY`, `OLLAMA_HOST`, `NVIDIA_API_KEY`, `GROQ_API_KEY`, `BYTEPLUS_API_KEY`, or `VOLCENGINE_API_KEY`).

## Switching Models

### Interactive Picker

Run `/model` in the TUI:

- **Connected (`[connected]`)**: Shows models from providers that already have credentials configured.
- **Free models (`[free models]`)**: Zero-cost models available right away when no API key is configured yet.
- **All providers (`Tab`)**: Cycle between Connected, Free, and All scopes to inspect context/thinking capabilities.
- **Favorites (`Ctrl+F`)**: Pin frequently used models to the top of the list.

### CLI & Environment Overrides

You can override the model or provider at startup:

```bash
# Override model or provider via CLI flags
hzcode --provider anthropic --model claude-sonnet-4-6

# Or via environment variable
HZ_MODEL=gpt-5-codex hzcode
```

## Thinking Effort & Provider Quirks

HorizonCode tracks per-provider capabilities and adapts requests automatically:

- **Thinking / Reasoning Models**: Models tagged `[thinking]` in the picker support configurable reasoning effort (`minimal`, `low`, `medium`, `high`, or `auto`).
- **Provider Quirks & Wire Resilience**: HorizonCode automatically applies compatibility shims per provider (`ensure_system_first`, `trim_tool_call_ids`, `disable_strict_tools`), UTF-16 lone-surrogate wire sanitization (`wire-sanitize`), SSE idle watchdogs, Google Vertex `global` 404 fallback with RPC `RetryInfo` backoff parsing, Anthropic rejected-beta strip-and-retry (plus opt-in `HZ_ANTHROPIC_CACHE_1H=1` and `HZ_ANTHROPIC_WARM_CACHE_EDITS=1`), bounded stream readers (`bounded-stream.ts` on Bedrock and Ollama), and OpenAI in-band SSE error recovery so tool calling stays reliable across every backend.
