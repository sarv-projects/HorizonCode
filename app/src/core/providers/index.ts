/**
 * providers/index.ts — pick the provider the configuration asked for.
 *
 * `mockFlag` (the --mock flag with HZ_ALLOW_MOCK_PROVIDER=1) forces the offline provider so the
 * chat always works; a real provider without a key reports that clearly instead
 * of failing with an opaque 401. Ollama is the exception: a local server needs
 * no key, and a refused connection is already the readable error. The mock is
 * reached ONLY through `--mock` or an explicit `HZ_PROVIDER=mock`; an unknown
 * provider id fails loud (it names the id and lists the valid providers) rather
 * than silently becoming a fake offline chat.
 */

import { homedir } from "node:os";
import type { Provider, ProviderEvent } from "../../contracts";
import type { HzConfig } from "../config";
import type { KernelClient } from "../kernel-client";
import { PROVIDER_NAMES } from "../config";
import { createAnthropicProvider } from "./anthropic";
import { createAzureOpenAiProvider } from "./azure";
import { bedrockEndpointForRegion, createBedrockProvider } from "./bedrock";
import { createGoogleProvider } from "./google";
import { createVertexProvider, loadVertexServiceAccount, type VertexServiceAccount } from "./vertex";
import { createMockProvider } from "./mock";
import { createOllamaProvider } from "./ollama";
import { createOpenAiProvider } from "./openai";
import { createOpenAiCompatibleProvider } from "./openai-compatible";
import { createModelFallbackProvider, parseModelFallbackEntries } from "./model-fallback";
import { wrapProviderWithResponsesSteer } from "./responses-steer-product";
import { formatterFromResolvedConfig } from "./message-formatter";
import { wrapAnthropicToolProvider } from "./toolconv/wrap-anthropic";
import { wrapDeepseekToolProvider } from "./toolconv/wrap-deepseek";
import { wrapGemmaToolProvider } from "./toolconv/wrap-gemma";
import { wrapGeminiToolProvider } from "./toolconv/wrap-gemini";
import { wrapGlmToolProvider } from "./toolconv/wrap-glm";
import { wrapHarmonyToolProvider } from "./toolconv/wrap-harmony";
import { wrapHermesToolProvider } from "./toolconv/wrap-hermes";
import { wrapKimiToolProvider } from "./toolconv/wrap-kimi";
import { wrapMinimaxToolProvider } from "./toolconv/wrap-minimax";
import { wrapQwen3ToolProvider } from "./toolconv/wrap-qwen3";
import { wrapXmlToolProvider } from "./toolconv/wrap-xml";

export { createMockProvider, MOCK_GREETING } from "./mock";
export { createAnthropicProvider, toAnthropicMessages, toAnthropicTools } from "./anthropic";
export { createAzureOpenAiProvider, azureChatCompletionsUrl, DEFAULT_AZURE_API_VERSION } from "./azure";
export {
  createBedrockProvider,
  signBedrockRequest,
  bedrockConverseUrl,
  bedrockEndpointForRegion,
  isBedrockMantleEnabled,
} from "./bedrock";
export {
  createVertexProvider,
  resolveVertexUrl,
  buildVertexJwtAssertion,
  exchangeVertexServiceAccountToken,
  isVertexAnthropicModel,
  loadVertexServiceAccount,
} from "./vertex";
export type { VertexProviderOptions, VertexServiceAccount } from "./vertex";
export { createOpenAiProvider, toOpenAiMessages, toOpenAiTools } from "./openai";
export { createOpenAiCompatibleProvider } from "./openai-compatible";
export type { OpenAiCompatibleOptions } from "./openai-compatible";
export { createGoogleProvider, toGoogleContents, toGoogleTools } from "./google";
export { createOllamaProvider, toOllamaMessages, toOllamaTools } from "./ollama";
export {
  createWsFallbackLatch,
  type WsFallbackLatch,
  type WsFallbackLatchOptions,
  type WsLatchState,
} from "./ws-fallback-latch";
export {
  createModelFallbackProvider,
  parseModelFallbackEntries,
  parseModelFallbacks,
  type ModelFallbackEntry,
  type ModelFallbackTarget,
  type ModelFallbackInfo,
} from "./model-fallback";
import { createWsFallbackLatch, type WsFallbackLatch } from "./ws-fallback-latch";

/** Process-local advisory WS→HTTP fallback latch keyed by routing token (V-2). */
export const defaultWsFallbackLatch: WsFallbackLatch = createWsFallbackLatch();

export function shouldAttemptWsRoute(token: string, latch: WsFallbackLatch = defaultWsFallbackLatch): boolean {
  return latch.shouldAttemptWs(token);
}

export function recordWsRouteOutcome(
  token: string,
  ok: boolean,
  reason = "ws_transport_error",
  latch: WsFallbackLatch = defaultWsFallbackLatch,
): void {
  if (ok) latch.recordSuccess(token);
  else latch.recordFailure(token, reason);
}

export interface MakeProviderOptions {
  /** Force the offline mock provider regardless of the configuration. */
  mockFlag?: boolean;
  /** Kernel client threaded to OAuth refresh commits (ruling **1305**). */
  kernel?: KernelClient;
}

/** A provider that explains, in one event, which key is missing. */
function missingKeyProvider(provider: string, envVar: string): Provider {
  const message =
    `No API key for ${provider}. Set HZ_API_KEY or ${envVar}, or run hzcode login ${provider}.`;
  return {
    name: provider,
    async *stream(): AsyncIterable<ProviderEvent> {
      yield { type: "error", message };
      yield { type: "done", stopReason: "end" };
    },
  };
}

/**
 * A provider that explains, in one event, that the configured provider id is
 * not known — then ends the turn cleanly (the same shape as
 * `missingKeyProvider`). This is the fail-loud default: a typo in HZ_PROVIDER
 * must never silently become the offline mock chat.
 */
function unknownProviderProvider(id: string, validNames: readonly string[]): Provider {
  const message =
    `Unknown provider "${id}". Valid providers are: ${validNames.join(", ")} ` +
    `(plus any provider registered in your config). ` +
    `Check HZ_PROVIDER and hzcode --list-models for valid ids.`;
  return {
    name: id,
    async *stream(): AsyncIterable<ProviderEvent> {
      yield { type: "error", message };
      yield { type: "done", stopReason: "end" };
    },
  };
}

/**
 * A provider that explains, in one event, that a registered host has no model
 * configured — then ends the turn cleanly (the same shape as
 * `missingKeyProvider`). Forwarding a placeholder model id (historically the
 * mock's `mock-1`) to a real host yields an opaque 400/404; this is the
 * fail-loud guard that keeps that silent-wrong-thing from reaching the wire.
 */
function noModelProvider(provider: string): Provider {
  const message =
    `No model configured for "${provider}". Set HZ_MODEL or add a models[] ` +
    `entry to the provider in your config.`;
  return {
    name: provider,
    async *stream(): AsyncIterable<ProviderEvent> {
      yield { type: "error", message };
      yield { type: "done", stopReason: "end" };
    },
  };
}

/** Fail closed when a resolved provider carries an unsupported wire protocol. */
function unsupportedProtocolProvider(provider: string, protocol: string): Provider {
  const message =
    `Unsupported protocol "${protocol}" for provider "${provider}". ` +
    `Supported protocols are: openai-chat, openai-responses, anthropic-messages, google-gemini, ollama.`;
  return {
    name: provider,
    async *stream(): AsyncIterable<ProviderEvent> {
      yield { type: "error", message };
      yield { type: "done", stopReason: "end" };
    },
  };
}

function credentialApiKey(credential: NonNullable<HzConfig["resolved"]>["credential"]): string | undefined {
  if (credential.kind === "apiKey") return credential.value;
  if (credential.kind === "oauth") return credential.accessToken;
  return undefined;
}

function withToolFormat(provider: Provider, config: HzConfig): Provider {
  if (config.toolFormat === "xml") return wrapXmlToolProvider(provider);
  if (config.toolFormat === "hermes") return wrapHermesToolProvider(provider);
  if (config.toolFormat === "qwen3") return wrapQwen3ToolProvider(provider);
  if (config.toolFormat === "harmony") return wrapHarmonyToolProvider(provider);
  if (config.toolFormat === "kimi") return wrapKimiToolProvider(provider);
  if (config.toolFormat === "glm") return wrapGlmToolProvider(provider);
  if (config.toolFormat === "deepseek") return wrapDeepseekToolProvider(provider);
  if (config.toolFormat === "gemini") return wrapGeminiToolProvider(provider);
  if (config.toolFormat === "gemma") return wrapGemmaToolProvider(provider);
  if (config.toolFormat === "minimax") return wrapMinimaxToolProvider(provider);
  if (config.toolFormat === "anthropic") return wrapAnthropicToolProvider(provider);
  return provider;
}

/**
 * The provider the runtime will talk to, with the cross-model fallback chain
 * (ruling **1284**): `HZ_FALLBACK_MODELS=a,b` retries a pre-output failure on
 * the same provider with model a, then b. Absent env = primary only.
 */
/** Conventional env-key name per builtin provider (mirrors config.ts). */
function conventionalProviderKey(provider: string): string | undefined {
  const env = process.env;
  const pick = (...names: string[]): string | undefined => {
    for (const n of names) {
      const v = env[n];
      if (typeof v === "string" && v.trim() !== "") return v;
    }
    return undefined;
  };
  switch (provider) {
    case "anthropic":
      return pick("ANTHROPIC_API_KEY");
    case "openai":
      return pick("OPENAI_API_KEY");
    case "google":
      return pick("GEMINI_API_KEY", "GOOGLE_API_KEY");
    case "nvidia":
      return pick("NVIDIA_API_KEY");
    case "azure":
      return pick("AZURE_OPENAI_API_KEY");
    case "bedrock":
      return pick("AWS_ACCESS_KEY_ID");
    case "openrouter":
      return pick("OPENROUTER_API_KEY");
    case "deepseek":
      return pick("DEEPSEEK_API_KEY");
    case "groq":
      return pick("GROQ_API_KEY");
    case "xai":
      return pick("XAI_API_KEY");
    case "mistral":
      return pick("MISTRAL_API_KEY");
    case "together":
      return pick("TOGETHER_API_KEY");
    default:
      return undefined;
  }
}

export function makeProvider(config: HzConfig, opts: MakeProviderOptions = {}): Provider {
  const primary = makePrimaryProvider(config, opts);
  if (opts.mockFlag === true || config.provider === "mock" || config.model === "") return primary;
  const entries = parseModelFallbackEntries(process.env.HZ_FALLBACK_MODELS).filter(
    (e) => !(e.model === config.model && (e.provider === undefined || e.provider === config.provider)),
  );
  if (entries.length === 0) return primary;
  const targets = [{ provider: primary, model: config.model }];
  for (const entry of entries) {
    const sameProvider =
      entry.provider === undefined ||
      entry.provider === config.provider ||
      entry.provider === config.resolved?.name;
    if (sameProvider && entry.baseUrl === undefined) {
      targets.push({ provider: primary, model: entry.model });
    } else if (sameProvider && entry.baseUrl !== undefined) {
      // Per-entry baseUrl override (ruling **1287**): rebuild on the same
      // provider/resolved shape with the override endpoint.
      const derived: HzConfig = config.resolved
        ? { ...config, model: entry.model, resolved: { ...config.resolved, baseUrl: entry.baseUrl } }
        : { ...config, model: entry.model, baseUrl: entry.baseUrl };
      targets.push({ provider: makePrimaryProvider(derived, opts), model: entry.model });
    } else if (entry.provider !== undefined) {
      // Cross-provider entry (ruling **1285**): derive a clean config for the
      // target provider without leaking the primary provider's baseUrl or apiKey.
      const derived: HzConfig = {
        ...config,
        provider: entry.provider,
        model: entry.model,
        resolved: undefined,
        baseUrl: entry.baseUrl,
        apiKey: conventionalProviderKey(entry.provider),
      };
      targets.push({ provider: makePrimaryProvider(derived, opts), model: entry.model });
    }
  }
  return createModelFallbackProvider(targets);
}

/** The single configured provider (fallback wrapping lives in `makeProvider`). */
function makePrimaryProvider(config: HzConfig, opts: MakeProviderOptions = {}): Provider {
  if (opts.mockFlag) return withToolFormat(createMockProvider(), config);

  // A registered (config-declared) provider resolves to the generic
  // openai-compatible adapter — endpoint + credential as DATA, never code. An
  // entry that wanted a key but could not find one reports it the same way a
  // built-in does; a keyless entry (kind "none", no key declared) streams. An
  // entry with no model configured fails loud rather than forwarding a
  // placeholder id to the real host.
  // H-4: select the message formatter from config data ONLY. When the class
  // key is unset this is `undefined` and each adapter keeps its native
  // converter (byte-identical default); when set it is a built-in dialect,
  // statically selected — no dynamic import, no new dependency. Every adapter,
  // including Anthropic, consumes this same resolved formatter.
  const formatter = formatterFromResolvedConfig(config.formatMessageClass);
  const resolved = config.resolved;
  if (config.provider === "google-vertex" || resolved?.name === "google-vertex") {
    const project = process.env.GOOGLE_VERTEX_PROJECT?.trim() || process.env.GOOGLE_CLOUD_PROJECT?.trim();
    const location = process.env.GOOGLE_VERTEX_LOCATION?.trim() || process.env.CLOUD_ML_REGION?.trim() || "us-central1";
    const accessToken =
      process.env.GOOGLE_VERTEX_ACCESS_TOKEN?.trim() ||
      (config.apiKey && !config.apiKey.endsWith(".json") ? config.apiKey : undefined);
    const credentialsPath =
      process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim() ||
      (config.apiKey && config.apiKey.endsWith(".json") ? config.apiKey : undefined);
    let serviceAccount: VertexServiceAccount | undefined;
    if (!project && credentialsPath) {
      try {
        serviceAccount = loadVertexServiceAccount(credentialsPath);
      } catch {
        /* let missingKeyProvider / vertex auth report invalid credentials */
      }
    }
    const effectiveProject = project || serviceAccount?.project_id?.trim();
    if (!effectiveProject || (!accessToken && !credentialsPath)) {
      return withToolFormat(
        missingKeyProvider(
          "google-vertex",
          "GOOGLE_VERTEX_PROJECT + GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_VERTEX_ACCESS_TOKEN",
        ),
        config,
      );
    }
    return withToolFormat(
      createVertexProvider({
        project: effectiveProject,
        location,
        accessToken,
        serviceAccount,
        credentialsPath,
        endpoint: config.baseUrl,
        headers: resolved?.headers,
      }),
      config,
    );
  }
  if (resolved) {
    const missingEnvHint =
      resolved.envKeys && resolved.envKeys.length > 0
        ? resolved.envKeys.join(" or ")
        : "HZ_API_KEY or the provider's envKey";
    if (resolved.credential.kind === "none" && resolved.wantsKey) {
      return missingKeyProvider(resolved.name, missingEnvHint);
    }
    if (config.model === "") {
      return noModelProvider(resolved.name);
    }
    const home =
      (typeof process.env.HOME === "string" && process.env.HOME !== "" ? process.env.HOME : undefined) ??
      (typeof process.env.USERPROFILE === "string" && process.env.USERPROFILE !== "" ? process.env.USERPROFILE : undefined) ??
      homedir();
    const key = credentialApiKey(resolved.credential);
    switch (resolved.protocol) {
      case "openai-chat":
        return withToolFormat(
          createOpenAiCompatibleProvider({
            name: resolved.name,
            baseUrl: resolved.baseUrl,
            credential: resolved.credential,
            oauth: resolved.oauth,
            home,
            kernel: opts.kernel,
            messageFormatter: formatter,
            headers: resolved.headers,
            ...(resolved.toolIdMaxLength !== undefined
              ? {
                  toolIdRule: {
                    vendor: resolved.name,
                    maxLength: resolved.toolIdMaxLength,
                    allowed: /[A-Za-z0-9_-]/,
                    prefix: resolved.toolIdPrefix ?? "",
                  },
                }
              : {}),
          }),
          config,
        );
      case "anthropic-messages": {
        if (!key) return missingKeyProvider(resolved.name, missingEnvHint);
        const inner = createAnthropicProvider({
          apiKey: key,
          baseUrl: resolved.baseUrl,
          messageFormatter: formatter,
          headers: resolved.headers,
        });
        return withToolFormat({ ...inner, name: resolved.name }, config);
      }
      case "openai-responses": {
        if (!key) return missingKeyProvider(resolved.name, missingEnvHint);
        const inner = wrapProviderWithResponsesSteer(
          createOpenAiProvider({
            apiKey: key,
            baseUrl: resolved.baseUrl,
            messageFormatter: formatter,
            headers: resolved.headers,
          }),
          { apiKey: key },
        );
        return withToolFormat({ ...inner, name: resolved.name }, config);
      }
      case "google-gemini": {
        if (!key) return missingKeyProvider(resolved.name, missingEnvHint);
        const inner = createGoogleProvider({
          apiKey: key,
          baseUrl: resolved.baseUrl,
          messageFormatter: formatter,
          headers: resolved.headers,
        });
        return withToolFormat({ ...inner, name: resolved.name }, config);
      }
      case "ollama": {
        const inner = createOllamaProvider({
          apiKey: key,
          baseUrl: resolved.baseUrl,
          messageFormatter: formatter,
          headers: resolved.headers,
        });
        return withToolFormat({ ...inner, name: resolved.name }, config);
      }
      default:
        return unsupportedProtocolProvider(resolved.name, String(resolved.protocol));
    }
  }

  switch (config.provider) {
    case "anthropic":
      return withToolFormat(
        config.apiKey
          ? createAnthropicProvider({ apiKey: config.apiKey, baseUrl: config.baseUrl, messageFormatter: formatter })
          : missingKeyProvider("anthropic", "ANTHROPIC_API_KEY"),
        config,
      );
    case "openai": {
      const openai = config.apiKey
        ? wrapProviderWithResponsesSteer(
            createOpenAiProvider({ apiKey: config.apiKey, baseUrl: config.baseUrl, messageFormatter: formatter }),
            { apiKey: config.apiKey },
          )
        : missingKeyProvider("openai", "OPENAI_API_KEY");
      return withToolFormat(openai, config);
    }
    case "google":
      return withToolFormat(
        config.apiKey
          ? createGoogleProvider({ apiKey: config.apiKey, baseUrl: config.baseUrl, messageFormatter: formatter })
          : missingKeyProvider("google", "GEMINI_API_KEY or GOOGLE_API_KEY"),
        config,
      );
    case "nvidia":
      // NVIDIA NIM: OpenAI-chat compatible, authenticated by NVIDIA_API_KEY.
      // The base URL already carries /v1; openAiChatCompletionsUrl detects it.
      return withToolFormat(
        config.apiKey
          ? createOpenAiCompatibleProvider({
              name: "nvidia",
              baseUrl: config.baseUrl ?? "https://integrate.api.nvidia.com/v1",
              credential: { kind: "apiKey", value: config.apiKey },
              messageFormatter: formatter,
            })
          : missingKeyProvider("nvidia", "NVIDIA_API_KEY"),
        config,
      );
    case "azure":
      // Azure OpenAI: deployment-scoped URL + api-key header (ruling **1290**).
      // config.baseUrl is the resource endpoint; config.model is the deployment.
      return withToolFormat(
        config.apiKey
          ? createAzureOpenAiProvider({
              endpoint: config.baseUrl ?? "https://resource.openai.azure.com",
              apiKey: config.apiKey,
              messageFormatter: formatter,
            })
          : missingKeyProvider("azure", "AZURE_OPENAI_API_KEY"),
        config,
      );
    case "bedrock": {
      // Bedrock Converse: SigV4 env credentials only (ruling **1291**); the
      // region comes from the endpoint host, else AWS_REGION env.
      const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim();
      const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim();
      if (!accessKeyId || !secretAccessKey) {
        return withToolFormat(missingKeyProvider("bedrock", "AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY"), config);
      }
      const defaultRegion =
        process.env.AWS_REGION?.trim() ||
        process.env.AWS_DEFAULT_REGION?.trim() ||
        "us-east-1";
      const endpoint = config.baseUrl ?? bedrockEndpointForRegion(defaultRegion);
      const region =
        /bedrock-(?:runtime|mantle)\.([a-z0-9-]+)\.(?:amazonaws\.com|api\.aws)/.exec(endpoint)?.[1] ??
        defaultRegion;
      return withToolFormat(
        createBedrockProvider({
          credentials: {
            accessKeyId,
            secretAccessKey,
            sessionToken: process.env.AWS_SESSION_TOKEN?.trim() || undefined,
          },
          region,
          endpoint,
        }),
        config,
      );
    }
    case "ollama":
      // No key required: a local server (a key only fronts a proxy deployment).
      return withToolFormat(createOllamaProvider({ apiKey: config.apiKey, baseUrl: config.baseUrl, messageFormatter: formatter }), config);
    case "mock":
      return withToolFormat(createMockProvider(), config);
    default:
      // Fail loud: an unknown id (a typo'd HZ_PROVIDER) is reported, never
      // silently turned into the offline mock. The mock is only reachable via
      // the --mock flag (above) or an explicit `case "mock"`.
      return unknownProviderProvider(config.provider, PROVIDER_NAMES);
  }
}
