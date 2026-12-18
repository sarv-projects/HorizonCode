/**
 * provider-presets.ts — Unified HorizonCode-superset provider catalog (Wave 23).
 *
 * Single source of truth for built-in and OpenAI-compatible providers ported from
 * `HorizonCode core + HorizonCode's native adapters.
 * Powers `/connect [provider]`, `hzcode login <provider>`, `Runtime.connectProvider()`,
 * `/model <provider>/<model>` auto-swap, and the interactive `/model` picker.
 */

import { loadCatalog } from "./catalog/catalog";

export type ProviderAdapterKind = "openai" | "anthropic" | "google" | "nvidia" | "ollama" | "openai-compatible";

export interface ProviderPreset {
  /** Canonical provider slug (matches models.dev / HorizonCode id where possible). */
  readonly id: string;
  /** Additional lookup aliases (e.g. "together" -> "togetherai", "dashscope" -> "alibaba"). */
  readonly aliases?: readonly string[];
  /** Human-readable display name. */
  readonly name: string;
  /** Primary env var written by `/connect` and `hzcode login`. */
  readonly envVar: string;
  /** Alternate env vars also accepted if already exported in the environment. */
  readonly altEnvVars?: readonly string[];
  /** Optional expected API key prefix hint (advisory only). */
  readonly keyPrefix?: string;
  /** Canonical API base URL for OpenAI-compatible / native endpoints. */
  readonly baseUrl: string;
  /** Underlying HorizonCode adapter used by `makeProvider()`. */
  readonly adapter: ProviderAdapterKind;
  /** Default model id used when connecting this provider without an explicit model. */
  readonly defaultModel: string;
  /** Short one-line description shown in `/connect` and `/model`. */
  readonly description: string;
  /** True when the provider runs locally without requiring an API key. */
  readonly keyless?: boolean;
}

/**
 * Ordered list of all built-in + HorizonCode-parity providers.
 * Keep the first 7 entries in their established order for wizard numeric stability.
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI",
    envVar: "OPENAI_API_KEY",
    keyPrefix: "sk-",
    baseUrl: "https://api.openai.com/v1",
    adapter: "openai",
    defaultModel: "gpt-4o",
    description: "GPT-4o, GPT-5, o1, o3-mini",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    envVar: "ANTHROPIC_API_KEY",
    keyPrefix: "sk-ant-",
    baseUrl: "https://api.anthropic.com",
    adapter: "anthropic",
    defaultModel: "claude-3-7-sonnet-20250219",
    description: "Claude 3.7 Sonnet, Claude 4.5 / Haiku",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    envVar: "OPENROUTER_API_KEY",
    keyPrefix: "sk-or-",
    baseUrl: "https://openrouter.ai/api/v1",
    adapter: "openai-compatible",
    defaultModel: "anthropic/claude-3.7-sonnet",
    description: "Unified gateway for 400+ models",
  },
  {
    id: "groq",
    name: "Groq",
    envVar: "GROQ_API_KEY",
    keyPrefix: "gsk_",
    baseUrl: "https://api.groq.com/openai/v1",
    adapter: "openai-compatible",
    defaultModel: "llama-3.3-70b-versatile",
    description: "Ultra-fast LPU inference (Llama 3.3, DeepSeek)",
  },
  {
    id: "google",
    aliases: ["gemini"],
    name: "Google Gemini",
    envVar: "GEMINI_API_KEY",
    altEnvVars: ["GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
    baseUrl: "https://generativelanguage.googleapis.com",
    adapter: "google",
    defaultModel: "gemini-2.5-pro",
    description: "Gemini 2.5 Pro, 2.5 Flash",
  },
  {
    id: "nvidia",
    aliases: ["nim", "nvidia-nim"],
    name: "NVIDIA NIM",
    envVar: "NVIDIA_API_KEY",
    keyPrefix: "nvapi-",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    adapter: "nvidia",
    defaultModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    description: "NVIDIA Nemotron & enterprise NIM endpoints",
  },
  {
    id: "ollama",
    name: "Ollama (Local)",
    envVar: "OLLAMA_HOST",
    baseUrl: "http://127.0.0.1:11434",
    adapter: "ollama",
    defaultModel: "llama3.2",
    description: "Local models via Ollama (no API key required)",
    keyless: true,
  },
  // --- HorizonCode-parity providers (ported from HorizonCode core) ---
  {
    id: "deepseek",
    name: "DeepSeek",
    envVar: "DEEPSEEK_API_KEY",
    keyPrefix: "sk-",
    baseUrl: "https://api.deepseek.com/v1",
    adapter: "openai-compatible",
    defaultModel: "deepseek-chat",
    description: "DeepSeek V3 / V4 / R1 reasoning & coding",
  },
  {
    id: "xai",
    aliases: ["grok"],
    name: "xAI (Grok)",
    envVar: "XAI_API_KEY",
    keyPrefix: "xai-",
    baseUrl: "https://api.x.ai/v1",
    adapter: "openai-compatible",
    defaultModel: "grok-3",
    description: "Grok models via xAI API",
  },
  {
    id: "mistral",
    name: "Mistral AI",
    envVar: "MISTRAL_API_KEY",
    baseUrl: "https://api.mistral.ai/v1",
    adapter: "openai-compatible",
    defaultModel: "mistral-large-latest",
    description: "Mistral Large, Codestral, Devstral",
  },
  {
    id: "togetherai",
    aliases: ["together"],
    name: "Together AI",
    envVar: "TOGETHER_API_KEY",
    altEnvVars: ["TOGETHER_AI_API_KEY"],
    baseUrl: "https://api.together.xyz/v1",
    adapter: "openai-compatible",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    description: "Fast open-weights hosting (Llama, Qwen, DeepSeek)",
  },
  {
    id: "fireworks-ai",
    aliases: ["fireworks"],
    name: "Fireworks AI",
    envVar: "FIREWORKS_API_KEY",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    adapter: "openai-compatible",
    defaultModel: "accounts/fireworks/models/deepseek-v3",
    description: "Low-latency serverless & fine-tuned inference",
  },
  {
    id: "cerebras",
    name: "Cerebras",
    envVar: "CEREBRAS_API_KEY",
    baseUrl: "https://api.cerebras.ai/v1",
    adapter: "openai-compatible",
    defaultModel: "llama-3.3-70b",
    description: "Wafer-scale ultra-high-speed inference",
  },
  {
    id: "deepinfra",
    name: "DeepInfra",
    envVar: "DEEPINFRA_API_KEY",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    adapter: "openai-compatible",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct",
    description: "Open-weights serverless API",
  },
  {
    id: "moonshotai",
    aliases: ["moonshot", "kimi"],
    name: "Moonshot AI (Kimi)",
    envVar: "MOONSHOT_API_KEY",
    altEnvVars: ["MOONSHOTAI_API_KEY"],
    baseUrl: "https://api.moonshot.ai/v1",
    adapter: "openai-compatible",
    defaultModel: "kimi-k2-0711-preview",
    description: "Kimi long-context & agentic models",
  },
  {
    id: "alibaba",
    aliases: ["dashscope", "qwen"],
    name: "Alibaba (DashScope)",
    envVar: "DASHSCOPE_API_KEY",
    altEnvVars: ["ALIBABA_API_KEY"],
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    adapter: "openai-compatible",
    defaultModel: "qwen-max",
    description: "Qwen3 / Qwen-Coder via DashScope",
  },
  {
    id: "minimax",
    name: "MiniMax",
    envVar: "MINIMAX_API_KEY",
    baseUrl: "https://api.minimax.io/v1",
    adapter: "openai-compatible",
    defaultModel: "MiniMax-M1",
    description: "MiniMax M1 / M3 reasoning & coding",
  },
  {
    id: "zai",
    aliases: ["zhipuai", "glm"],
    name: "Z.AI (Zhipu GLM)",
    envVar: "ZAI_API_KEY",
    altEnvVars: ["ZHIPU_API_KEY"],
    baseUrl: "https://api.z.ai/api/paas/v4",
    adapter: "openai-compatible",
    defaultModel: "glm-4.5",
    description: "GLM-4.5 / GLM-5 models via Z.AI",
  },
  {
    id: "zai-coding-plan",
    name: "Z.AI Coding Plan",
    envVar: "ZAI_API_KEY",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    adapter: "openai-compatible",
    defaultModel: "glm-4.5",
    description: "Z.AI dedicated coding-plan endpoint",
  },
  {
    id: "venice",
    name: "Venice AI",
    envVar: "VENICE_API_KEY",
    baseUrl: "https://api.venice.ai/api/v1",
    adapter: "openai-compatible",
    defaultModel: "llama-3.3-70b",
    description: "Private, uncensored inference via Venice",
  },
  {
    id: "cohere",
    name: "Cohere",
    envVar: "COHERE_API_KEY",
    baseUrl: "https://api.cohere.ai/compatibility/v1",
    adapter: "openai-compatible",
    defaultModel: "command-a-03-2025",
    description: "Command A & enterprise RAG models",
  },
  {
    id: "perplexity",
    name: "Perplexity",
    envVar: "PERPLEXITY_API_KEY",
    baseUrl: "https://api.perplexity.ai",
    adapter: "openai-compatible",
    defaultModel: "sonar-pro",
    description: "Sonar web-grounded search & reasoning",
  },
  {
    id: "baseten",
    name: "Baseten",
    envVar: "BASETEN_API_KEY",
    baseUrl: "https://inference.baseten.co/v1",
    adapter: "openai-compatible",
    defaultModel: "deepseek-ai/DeepSeek-V3-0324",
    description: "Dedicated high-throughput model deployments",
  },
  {
    id: "sambanova",
    name: "SambaNova",
    envVar: "SAMBANOVA_API_KEY",
    baseUrl: "https://api.sambanova.ai/v1",
    adapter: "openai-compatible",
    defaultModel: "Meta-Llama-3.3-70B-Instruct",
    description: "Fast RDU open-weights inference",
  },
  {
    id: "huggingface",
    aliases: ["hf"],
    name: "Hugging Face",
    envVar: "HF_TOKEN",
    altEnvVars: ["HUGGINGFACE_API_KEY"],
    baseUrl: "https://router.huggingface.co/v1",
    adapter: "openai-compatible",
    defaultModel: "Qwen/Qwen2.5-Coder-32B-Instruct",
    description: "Hugging Face Inference Router",
  },
  {
    id: "digitalocean",
    name: "DigitalOcean AI",
    envVar: "DIGITALOCEAN_ACCESS_TOKEN",
    altEnvVars: ["DIGITALOCEAN_API_KEY"],
    baseUrl: "https://inference.do-ai.run/v1",
    adapter: "openai-compatible",
    defaultModel: "deepseek-r1-distill-llama-70b",
    description: "DigitalOcean serverless inference",
  },
  {
    id: "vercel",
    aliases: ["vercel-ai-gateway"],
    name: "Vercel AI Gateway",
    envVar: "AI_GATEWAY_API_KEY",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    adapter: "openai-compatible",
    defaultModel: "anthropic/claude-3.7-sonnet",
    description: "Unified Vercel AI Gateway",
  },
  {
    id: "meta",
    name: "Meta Llama API",
    envVar: "META_API_KEY",
    baseUrl: "https://api.meta.ai/v1",
    adapter: "openai-compatible",
    defaultModel: "Llama-4-Maverick-17B-128E-Instruct-FP8",
    description: "Official Meta Llama API",
  },
  {
    id: "opencode",
    name: "OpenCode",
    envVar: "OPENCODE_API_KEY",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    adapter: "openai-compatible",
    defaultModel: "big-pickle",
    description: "OpenCode hosted gateway (includes free public models)",
  },
  {
    id: "github-copilot",
    aliases: ["copilot", "github"],
    name: "GitHub Copilot",
    envVar: "GITHUB_TOKEN",
    baseUrl: "https://api.githubcopilot.com",
    adapter: "openai-compatible",
    defaultModel: "gpt-4o",
    description: "GitHub Copilot models via token",
  },
  {
    id: "byteplus",
    aliases: ["byteplus-ark"],
    name: "BytePlus (ModelArk)",
    envVar: "BYTEPLUS_API_KEY",
    altEnvVars: ["ARK_API_KEY"],
    baseUrl: "https://ark.ap-southeast.bytepluses.com/api/v3",
    adapter: "openai-compatible",
    defaultModel: "deepseek-r1-250528",
    description: "BytePlus ModelArk global inference (Skylark, DeepSeek)",
  },
  {
    id: "volcengine",
    aliases: ["volcengine-ark", "doubao"],
    name: "Volcengine (Ark / Doubao)",
    envVar: "ARK_API_KEY",
    altEnvVars: ["VOLCENGINE_API_KEY"],
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    adapter: "openai-compatible",
    defaultModel: "doubao-1-5-pro-32k-250115",
    description: "Volcengine Ark (Doubao, DeepSeek CN)",
  },
  {
    id: "google-vertex",
    aliases: ["vertex", "vertex-ai"],
    name: "Google Vertex AI",
    envVar: "GOOGLE_VERTEX_ACCESS_TOKEN",
    altEnvVars: ["GOOGLE_APPLICATION_CREDENTIALS"],
    baseUrl: "https://us-central1-aiplatform.googleapis.com",
    adapter: "google",
    defaultModel: "gemini-2.5-pro",
    description: "Gemini & Claude models via Google Cloud Vertex AI",
  },
];

/** Find a preset by canonical id, alias, or display-name prefix (case-insensitive). */
export function findProviderPreset(query: string | undefined): ProviderPreset | undefined {
  const q = (query ?? "").trim().toLowerCase();
  if (!q) return undefined;
  for (const p of PROVIDER_PRESETS) {
    if (p.id.toLowerCase() === q) return p;
    if (p.aliases?.some((a) => a.toLowerCase() === q)) return p;
  }
  return PROVIDER_PRESETS.find(
    (p) => p.name.toLowerCase() === q || p.name.toLowerCase().startsWith(q),
  );
}

/** Return the first non-empty API key value for a preset from `env` (or undefined). */
export function resolveProviderPresetKey(
  preset: ProviderPreset,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (preset.keyless) return undefined;
  const primary = env[preset.envVar]?.trim();
  if (primary) return primary;
  for (const alt of preset.altEnvVars ?? []) {
    const val = env[alt]?.trim();
    if (val) return val;
  }
  return undefined;
}

/** True when a preset has usable credentials in `env` (or is keyless like Ollama). */
export function isProviderPresetConfigured(
  preset: ProviderPreset,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (preset.keyless) return true;
  return resolveProviderPresetKey(preset, env) !== undefined;
}

/** List all preset ids currently configured in `env`. */
export function detectConfiguredPresets(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return PROVIDER_PRESETS.filter((p) => !p.keyless && isProviderPresetConfigured(p, env)).map((p) => p.id);
}


export interface CatalogProviderEntry extends ProviderPreset {
  /** Number of models known for this provider in models.dev. */
  readonly modelCount: number;
  /** True for the curated popular 30 presets pinned at the top of `/connect`. */
  readonly popular: boolean;
}

let cachedCatalogProviders: readonly CatalogProviderEntry[] | undefined;

/**
 * Full list of ALL providers from `models-dev.snapshot.json` (~230 providers),
 * with the 30 popular `PROVIDER_PRESETS` pinned at the top. Powers `/connect`.
 */
export function allCatalogProviders(): readonly CatalogProviderEntry[] {
  if (cachedCatalogProviders) return cachedCatalogProviders;
  const seen = new Set<string>();
  const out: CatalogProviderEntry[] = [];
  let catalogProviders: Record<string, { id: string; name?: string; env?: string[]; baseUrl?: string; defaultModel: string; models: Record<string, unknown> }> = {};
  try {
    catalogProviders = loadCatalog().providers;
  } catch {
    catalogProviders = {};
  }

  for (const preset of PROVIDER_PRESETS) {
    seen.add(preset.id.toLowerCase());
    const cat = catalogProviders[preset.id];
    const modelCount = cat ? Object.keys(cat.models).length : 1;
    out.push({ ...preset, modelCount: Math.max(1, modelCount), popular: true });
  }

  const extras: CatalogProviderEntry[] = [];
  for (const [id, cat] of Object.entries(catalogProviders)) {
    const key = id.toLowerCase();
    if (seen.has(key) || key === "mock") continue;
    seen.add(key);
    const modelIds = Object.keys(cat.models ?? {});
    const primaryEnv = cat.env?.[0] ?? `${id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
    const altEnv = cat.env && cat.env.length > 1 ? cat.env.slice(1) : undefined;
    extras.push({
      id,
      name: cat.name?.trim() || id,
      envVar: primaryEnv,
      ...(altEnv ? { altEnvVars: altEnv } : {}),
      baseUrl: cat.baseUrl?.trim() || "",
      adapter: "openai-compatible",
      defaultModel: cat.defaultModel || modelIds[0] || "",
      description: `${modelIds.length} model${modelIds.length === 1 ? "" : "s"} (models.dev)`,
      modelCount: modelIds.length,
      popular: false,
    });
  }
  extras.sort((a, b) => a.name.localeCompare(b.name));
  cachedCatalogProviders = [...out, ...extras];
  return cachedCatalogProviders;
}

/** Resolve any provider by id, alias, or display name across all 230+ models.dev providers. */
export function resolveAnyProvider(query: string | undefined): CatalogProviderEntry | undefined {
  const q = (query ?? "").trim().toLowerCase();
  if (!q) return undefined;
  const preset = findProviderPreset(q);
  if (preset) {
    return allCatalogProviders().find((p) => p.id === preset.id);
  }
  const all = allCatalogProviders();
  return (
    all.find((p) => p.id.toLowerCase() === q) ??
    all.find((p) => p.name.toLowerCase() === q) ??
    all.find((p) => p.name.toLowerCase().startsWith(q))
  );
}
