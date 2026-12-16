# Providers & Catalog

## Catalog & Credential Resolution

- Model metadata and capabilities (`[thinking]`, context window, tool-calling quirks) are managed under `app/src/core/catalog/` and `app/src/core/provider-presets.ts`.
- `/model` defaults to **`[connected only]`** scope (filtering to providers with configured credentials) and toggles to **`[all providers]`** via `Tab`.
- `--mock` forces the built-in `mock-1` provider regardless of `HZ_MODEL` in the environment.

## Resilience & Quirk Shims

- Provider adapters apply per-provider compatibility shims (`ensure_system_first`, `trim_tool_call_ids`, `disable_strict_tools`).
- Retry and timeout policies (`app/src/core/providers/retry.ts`, `timeout.ts`, `failure-codes.ts`) distinguish transient network/rate-limit errors from non-retryable quota/auth failures.
