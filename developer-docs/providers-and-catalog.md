# Providers & Catalog

## Catalog & Credential Resolution

- Model metadata and capabilities (`[thinking]`, context window, tool-calling quirks) are managed under `app/src/core/catalog/` and `app/src/core/provider-presets.ts`.
- `/model` defaults to **`[connected]`** scope (providers with configured credentials) and cycles **`connected` → `free` → `all`** via `Tab`.
- `HZ_ALLOW_MOCK_PROVIDER=1 hzcode --mock` forces the built-in `mock-1` provider regardless of `HZ_MODEL` in the environment (gated behind `HZ_ALLOW_MOCK_PROVIDER=1` for offline demos and tests).

## Built-In Adapters & 33 Curated Presets

- **8 Built-In Adapters**: `anthropic`, `openai`, `azure-openai`, `google` (Gemini), `google-vertex` (native Google Vertex AI), `bedrock` (Amazon Bedrock Converse + Bedrock Mantle), `openrouter`, and `ollama` (plus any custom OpenAI-compatible endpoint).
- **33 Curated OpenAI-Compatible Presets**: Managed in `app/src/core/provider-presets.ts` — including NVIDIA NIM (`nvidia`), Groq, DeepSeek, Fireworks, Together, xAI, `byteplus`, `volcengine`, and other OpenAI-compatible endpoints.

## Resilience & Quirk Shims

- Provider adapters apply per-provider compatibility shims (`ensure_system_first`, `trim_tool_call_ids`, `disable_strict_tools`).
- Retry and timeout policies (`app/src/core/providers/retry.ts`, `timeout.ts`, `failure-codes.ts`) distinguish transient network/rate-limit errors from non-retryable quota/auth failures.
- **Provider Wire Hardening:**
  - **Vertex `global` 404 Fallback & Google RPC Hints:** `vertex.ts` automatically falls back to the `global` endpoint on regional 404s and parses Google RPC `RetryInfo` backoff hints from error bodies.
  - **Anthropic Rejected-Beta Retry & OpenAI In-Band SSE Errors:** `anthropic.ts` strips rejected beta headers and retries cleanly; `openai.ts` surfaces in-band SSE error frames instead of silently truncating streams.
  - **Wire Sanitization, Watchdogs & Tool-Call Repair:** Outbound provider payloads pass through `wire-sanitize.ts` (replacing lone UTF-16 surrogates that break JSON decoders), `timeout.ts` (`readWithIdleTimeout`) and `bounded-stream.ts` (`consumeBoundedStream` in `bedrock.ts`, `consumeBoundedLines` in `ollama.ts`) bound idle/stalled streams, while `tool-call-id.ts`, `tool-call-assembly.ts`, `tool-args-object.ts`, and `toolconv/` repair malformed IDs and degraded tool arguments.

## Prompt Caching & Wire Discipline
- **Anthropic Cache Wire (`anthropic-cache-wire.ts`, `anthropic.ts`)**: `applyAnthropicRequestCacheBreakpoints` is ON by default (`HZ_ANTHROPIC_CACHE_BREAKPOINTS=0` opts out). Sticky per-session `PromptCacheLatches` coordinate `HZ_ANTHROPIC_CACHE_1H=1` (`ttl: "1h"` + `extended-cache-ttl-2025-04-11`) and opt-in warm-cache MicroCompact via `HZ_ANTHROPIC_WARM_CACHE_EDITS=1` (`planAnthropicWarmCacheEdits` / `buildWarmCacheEdits` + `context-management-2025-06-27`, gated by `rejectedAnthropicBetas`).
- **System Prompt Wire & Cache Forensics**: `system-prompt-wire.ts` (`HZ_SYSTEM_PROMPT_IN_HISTORY=1`) splits stable prefix vs. volatile tail via `SYSTEM_PROMPT_BOUNDARY`; `cache-break-forensics.ts` tracks 12 cache-break signals across turns.
