# Providers & Catalog

## Catalog & Credential Resolution

- Model metadata and capabilities (`[thinking]`, context window, tool-calling quirks) are managed under `app/src/core/catalog/` and `app/src/core/provider-presets.ts`.
- `/model` defaults to **`[connected only]`** scope (filtering to providers with configured credentials) and toggles to **`[all providers]`** via `Tab`.
- `HZ_ALLOW_MOCK_PROVIDER=1 hzcode --mock` forces the built-in `mock-1` provider regardless of `HZ_MODEL` in the environment (gated behind `HZ_ALLOW_MOCK_PROVIDER=1` for offline demos and tests).

## Built-In Adapters & 33 Curated Presets (Track B)

- **8 Built-In Adapters**: `anthropic`, `openai`, `azure-openai`, `google` (Gemini), `google-vertex` (native Google Vertex AI), `bedrock` (Amazon Bedrock Converse + Bedrock Mantle), `openrouter`, and `ollama` (plus any custom OpenAI-compatible endpoint).
- **33 Curated OpenAI-Compatible Presets**: Managed in `app/src/core/provider-presets.ts` — including NVIDIA NIM (`nvidia`), Groq, DeepSeek, Fireworks, Together, xAI, `byteplus`, `volcengine`, and other OpenAI-compatible endpoints.

## Resilience & Quirk Shims

- Provider adapters apply per-provider compatibility shims (`ensure_system_first`, `trim_tool_call_ids`, `disable_strict_tools`).
- Retry and timeout policies (`app/src/core/providers/retry.ts`, `timeout.ts`, `failure-codes.ts`) distinguish transient network/rate-limit errors from non-retryable quota/auth failures.
- **2026-12-20 Hardening (Batches 1–15):**
  - **Vertex `global` 404 Fallback & Google RPC Hints:** `google-vertex.ts` automatically falls back to the `global` endpoint on regional 404s and parses Google RPC `RetryInfo` backoff hints from error bodies.
  - **Anthropic Rejected-Beta Retry & OpenAI In-Band SSE Errors:** `anthropic.ts` strips rejected beta headers and retries cleanly; `openai.ts` surfaces in-band SSE error frames instead of silently truncating streams.
  - **Wire Sanitization, Watchdogs & Tool-Call Repair:** Outbound provider payloads pass through `wire-sanitize.ts` (replacing lone UTF-16 surrogates that break JSON decoders), `sse-watchdog.ts` bounds idle/stalled streams, `api-normalize.ts` repairs malformed/oversized tool-call IDs, and `tool-call-repair.ts` / XML `arg_key` healing recover degraded tool arguments.
