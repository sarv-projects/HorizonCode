# Providers & Catalog

## Catalog & Credential Resolution

- Model metadata and capabilities (`[thinking]`, context window, tool-calling quirks) are managed under `app/src/core/catalog/` and `app/src/core/provider-presets.ts`.
- `/model` defaults to **`[connected only]`** scope (filtering to providers with configured credentials) and toggles to **`[all providers]`** via `Tab`.
- `HZ_ALLOW_MOCK_PROVIDER=1 hzcode --mock` forces the built-in `mock-1` provider regardless of `HZ_MODEL` in the environment (gated behind `HZ_ALLOW_MOCK_PROVIDER=1` for offline demos and tests).

## Built-In Adapters & 32 Curated Presets (Track B)

- **8 Built-In Adapters**: `anthropic`, `openai`, `azure-openai`, `google` (Gemini), `google-vertex` (native Google Vertex AI), `bedrock` (Amazon Bedrock Converse + Bedrock Mantle), `openrouter`, and `ollama` (plus any custom OpenAI-compatible endpoint).
- **32 Curated OpenAI-Compatible Presets**: Managed in `app/src/core/provider-presets.ts` — including NVIDIA NIM (`nvidia`), Groq, DeepSeek, Fireworks, Together, xAI, `byteplus`, `volcengine`, and other OpenAI-compatible endpoints.

## Resilience & Quirk Shims

- Provider adapters apply per-provider compatibility shims (`ensure_system_first`, `trim_tool_call_ids`, `disable_strict_tools`).
- Retry and timeout policies (`app/src/core/providers/retry.ts`, `timeout.ts`, `failure-codes.ts`) distinguish transient network/rate-limit errors from non-retryable quota/auth failures.
