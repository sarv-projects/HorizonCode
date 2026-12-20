/**
 * interactive-model-picker.ts — Interactive TTY Model & Provider Selector
 *
 * per HorizonCode's DialogModel <-> DialogIntegration loop, HorizonCode's
 * ModelPicker, and HorizonCode's SwitchCoder:
 *   - Live fuzzy search with provider connection badges (active / ready / no key)
 *   - Ctrl+P hotkey inside the modal to connect/configure any provider without leaving TUI
 *   - Automatic in-TUI `/connect <provider>` bridge when selecting an unconnected provider
 *   - Zero-restart live provider + model hot-swap via `runtime.connectProvider()`
 */

import * as readline from "node:readline";
import { registerTerminalRestore } from "./terminal-guard";
import type { Runtime } from "../contracts";
import { isFreeModelsDisabled, loadCatalog, type CatalogModel } from "../core/catalog/catalog";
import { hasStoredOAuthToken } from "../core/auth/builtin-oauth";
import { detectAvailableProviders } from "../core/config";
import {
  allCatalogProviders,
  detectConfiguredPresets,
  findProviderPreset,
  isProviderPresetConfigured,
  PROVIDER_PRESETS,
  resolveAnyProvider,
} from "../core/provider-presets";
import { filterModelOptions, moveModelIndex, updateModelQuery, type ModelNavState } from "./model-picker-nav";
import { loadModelPreferences, recordRecentModel, toggleFavoriteModel } from "./model-preferences";
import { runAuthWizard } from "./onboarding-wizard";
import { bold, cyan, dim, green, sanitizeDisplay, terminalWidth, truncate, yellow } from "./style";

export interface CuratedModelOption {
  provider: string;
  providerName: string;
  id: string;
  name: string;
  description: string;
  supportsThinking?: boolean;
  envVar?: string;
  wizardProviderId?: string;
  /** Context window size in tokens (from models.dev catalog). */
  contextWindow?: number;
  /** Normalized input modalities (e.g. ["Text", "Image"]). */
  modalities?: readonly string[];
  /** True when the model is zero-cost (e.g. OpenCode public free models). */
  isFree?: boolean;
  /** Optional per-model API base URL from models.dev. */
  baseUrl?: string;
}

/** Normalize raw models.dev modality tokens (e.g. "image/jpeg", "text") into concise labels. */
export function normalizeModalities(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) return ["Text"];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const lower = String(item).toLowerCase();
    let label: string | undefined;
    if (lower === "text" || lower.startsWith("text/")) label = "Text";
    else if (lower === "image" || lower.startsWith("image/")) label = "Image";
    else if (lower === "audio" || lower.startsWith("audio/")) label = "Audio";
    else if (lower === "video" || lower.startsWith("video/")) label = "Video";
    else if (lower === "pdf" || lower === "application/pdf") label = "PDF";
    if (label && !seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out.length > 0 ? out : ["Text"];
}

/** Format context token count compactly (e.g. 200000 -> "200K", 1048576 -> "1M"). */
export function formatContextWindow(tokens: number | undefined): string | undefined {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Math.abs(m - Math.round(m)) < 0.08 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

/**
 * Format the selected model's capability/context strip for `/model` footer:
 * e.g. `Text, Image · 200K · Reasoning` or `Text, Image · 1M · Reasoning · Free`.
 */
export function formatModelCapabilityStrip(model: CuratedModelOption | undefined): string {
  if (!model) return "";
  const parts: string[] = [];
  const mods = model.modalities && model.modalities.length > 0 ? [...model.modalities] : ["Text"];
  parts.push(mods.join(", "));
  const ctx = formatContextWindow(model.contextWindow);
  if (ctx) parts.push(ctx);
  if (model.supportsThinking) parts.push("Reasoning");
  if (model.isFree) parts.push("Free");
  return parts.join(" · ");
}

function isCatalogModelFree(meta: CatalogModel): boolean {
  const inputPrice = meta.cost?.input;
  if (typeof inputPrice === "number" && inputPrice === 0) return true;
  if (meta.id.toLowerCase().endsWith("-free") || meta.id.toLowerCase().endsWith(":free")) return true;
  return false;
}

export const CURATED_MODELS: readonly CuratedModelOption[] = [
  // OpenAI (keep gpt-4o at index 0 for deterministic numeric selection)
  { provider: "openai", providerName: "OpenAI", id: "gpt-4o", name: "GPT-4o", description: "Flagship multi-modal model", envVar: "OPENAI_API_KEY", wizardProviderId: "openai", contextWindow: 128000, modalities: ["Text", "Image"] },
  { provider: "openai", providerName: "OpenAI", id: "gpt-4o-mini", name: "GPT-4o Mini", description: "Fast, low-cost general chat & coding", envVar: "OPENAI_API_KEY", wizardProviderId: "openai", contextWindow: 128000, modalities: ["Text", "Image"] },
  { provider: "openai", providerName: "OpenAI", id: "o3-mini", name: "o3-mini", description: "Fast STEM/coding reasoning model", supportsThinking: true, envVar: "OPENAI_API_KEY", wizardProviderId: "openai", contextWindow: 200000, modalities: ["Text"] },
  { provider: "openai", providerName: "OpenAI", id: "o1", name: "o1", description: "Deep reasoning for complex algorithms", supportsThinking: true, envVar: "OPENAI_API_KEY", wizardProviderId: "openai", contextWindow: 200000, modalities: ["Text", "Image"] },

  // NVIDIA NIM
  { provider: "nvidia", providerName: "NVIDIA NIM", id: "nvidia/nemotron-3.5-super-vl-120b-a12b", name: "Nemotron 3.5 Super VL 120B", description: "NVIDIA flagship agentic & vision-language model", supportsThinking: true, envVar: "NVIDIA_API_KEY", wizardProviderId: "nvidia", contextWindow: 262144, modalities: ["Text", "Image"] },
  { provider: "nvidia", providerName: "NVIDIA NIM", id: "deepseek-ai/deepseek-r1", name: "DeepSeek R1 (NVIDIA NIM)", description: "Deep reasoning hosted on NVIDIA NIM", supportsThinking: true, envVar: "NVIDIA_API_KEY", wizardProviderId: "nvidia", contextWindow: 128000, modalities: ["Text"] },

  // Anthropic
  { provider: "anthropic", providerName: "Anthropic", id: "claude-3-7-sonnet-20250219", name: "Claude 3.7 Sonnet", description: "Hybrid reasoning & coding flagship", supportsThinking: true, envVar: "ANTHROPIC_API_KEY", wizardProviderId: "anthropic", contextWindow: 200000, modalities: ["Text", "Image"] },
  { provider: "anthropic", providerName: "Anthropic", id: "claude-3-5-sonnet-20241022", name: "Claude 3.5 Sonnet", description: "Fast, accurate agentic coder", envVar: "ANTHROPIC_API_KEY", wizardProviderId: "anthropic", contextWindow: 200000, modalities: ["Text", "Image"] },
  { provider: "anthropic", providerName: "Anthropic", id: "claude-3-5-haiku-20241022", name: "Claude 3.5 Haiku", description: "Ultra-fast lightweight model", envVar: "ANTHROPIC_API_KEY", wizardProviderId: "anthropic", contextWindow: 200000, modalities: ["Text", "Image"] },

  // OpenRouter
  { provider: "openrouter", providerName: "OpenRouter", id: "anthropic/claude-3.7-sonnet", name: "Claude 3.7 Sonnet (OpenRouter)", description: "Unified gateway for 100+ models", supportsThinking: true, envVar: "OPENROUTER_API_KEY", wizardProviderId: "openrouter", contextWindow: 200000, modalities: ["Text", "Image"] },

  // Groq (OpenAI-compatible)
  { provider: "groq", providerName: "Groq", id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B (Groq)", description: "Sub-second inference speed", envVar: "GROQ_API_KEY", wizardProviderId: "groq", contextWindow: 128000, modalities: ["Text"] },
  { provider: "groq", providerName: "Groq", id: "deepseek-r1-distill-llama-70b", name: "DeepSeek R1 70B (Groq)", description: "Open reasoning model at 300+ tok/s", supportsThinking: true, envVar: "GROQ_API_KEY", wizardProviderId: "groq", contextWindow: 128000, modalities: ["Text"] },

  // Google Gemini
  { provider: "google", providerName: "Google Gemini", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", description: "Long-context reasoning powerhouse", supportsThinking: true, envVar: "GEMINI_API_KEY", wizardProviderId: "google", contextWindow: 1048576, modalities: ["Text", "Image", "Audio", "Video", "PDF"] },
  { provider: "google", providerName: "Google Gemini", id: "gemini-2.0-flash", name: "Gemini 2.0 Flash", description: "Low-latency multimode speed", envVar: "GEMINI_API_KEY", wizardProviderId: "google", contextWindow: 1048576, modalities: ["Text", "Image", "Audio", "Video"] },

  // Ollama
  { provider: "ollama", providerName: "Ollama (Local)", id: "llama3.2", name: "Llama 3.2", description: "Local private inference", envVar: "OLLAMA_HOST", wizardProviderId: "ollama", contextWindow: 128000, modalities: ["Text"] },
  { provider: "ollama", providerName: "Ollama (Local)", id: "qwen2.5-coder", name: "Qwen 2.5 Coder", description: "Specialized open-source coding model", envVar: "OLLAMA_HOST", wizardProviderId: "ollama", contextWindow: 128000, modalities: ["Text"] },
];

export type ConnectWizardFn = typeof runAuthWizard;

type ConnectProviderFn = (
  provider: string,
  opts?: { model?: string; envVar?: string; baseUrl?: string; apiKey?: string },
) => { provider: string; model: string };

/** True when the model's provider already has usable credentials (or is local keyless / public free). */
export function isModelProviderConfigured(
  model: CuratedModelOption,
  availableProviders: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const pid = (model.wizardProviderId ?? model.provider).toLowerCase();
  if (pid === "opencode" && model.isFree && !isFreeModelsDisabled(env)) {
    return true;
  }
  if (model.provider === "ollama") {
    return Boolean(env.OLLAMA_HOST?.trim()) || availableProviders.has("ollama");
  }
  if (hasStoredOAuthToken(pid)) {
    return true;
  }
  const preset = findProviderPreset(model.wizardProviderId ?? model.provider);
  if (preset) {
    if (isProviderPresetConfigured(preset, env)) return true;
    if (preset.adapter === "openai-compatible") return false;
  }
  if (model.envVar) {
    const direct = env[model.envVar]?.trim();
    if (direct && direct.length > 0) return true;
    if (model.provider === "google" && env.GOOGLE_API_KEY?.trim()) return true;
    if (model.wizardProviderId === "groq" || model.wizardProviderId === "openrouter") {
      return false;
    }
  }
  return availableProviders.has(model.provider);
}

let cachedAllModels: readonly CuratedModelOption[] | undefined;

/**
 * Full HorizonCode-superset model list for interactive fuzzy `/model` search:
 * curated top models + all 33 preset defaults + models.dev catalog snapshot models.
 */
export function allPickerModels(): readonly CuratedModelOption[] {
  if (cachedAllModels) return cachedAllModels;
  const byKey = new Map<string, CuratedModelOption>();
  const out: CuratedModelOption[] = [];
  const push = (m: CuratedModelOption): void => {
    const key = `${(m.wizardProviderId ?? m.provider).toLowerCase()}\0${m.id.toLowerCase()}`;
    const existing = byKey.get(key);
    if (existing) {
      // Enrich curated/preset entries with richer models.dev metadata when available.
      if (existing.contextWindow === undefined && m.contextWindow !== undefined) existing.contextWindow = m.contextWindow;
      if (existing.modalities === undefined && m.modalities !== undefined) existing.modalities = m.modalities;
      if (existing.supportsThinking === undefined && m.supportsThinking !== undefined) existing.supportsThinking = m.supportsThinking;
      if (existing.isFree === undefined && m.isFree !== undefined) existing.isFree = m.isFree;
      if (existing.baseUrl === undefined && m.baseUrl !== undefined) existing.baseUrl = m.baseUrl;
      if (existing.name === existing.id && m.name !== m.id) existing.name = m.name;
      return;
    }
    const copy = { ...m };
    byKey.set(key, copy);
    out.push(copy);
  };
  for (const m of CURATED_MODELS) push(m);
  for (const preset of PROVIDER_PRESETS) {
    push({
      provider: preset.id,
      providerName: preset.name,
      id: preset.defaultModel,
      name: preset.defaultModel,
      description: preset.description,
      envVar: preset.envVar,
      wizardProviderId: preset.id,
    });
  }
  try {
    const catalog = loadCatalog();
    for (const preset of PROVIDER_PRESETS) {
      const catProv = catalog.providers[preset.id];
      if (!catProv) continue;
      for (const [modelId, meta] of Object.entries(catProv.models)) {
        if ((meta as { status?: string }).status === "deprecated") continue;
        const ctx = meta.limit?.context ? `${Math.round(meta.limit.context / 1000)}k ctx` : preset.description;
        push({
          provider: preset.id,
          providerName: preset.name,
          id: modelId,
          name: meta.name?.trim() || modelId,
          description: ctx,
          supportsThinking: Boolean(meta.capabilities?.reasoning),
          envVar: preset.envVar,
          wizardProviderId: preset.id,
          contextWindow: meta.limit?.context,
          modalities: normalizeModalities(meta.modalities?.input),
          isFree: isCatalogModelFree(meta),
          ...(meta.baseUrl ? { baseUrl: meta.baseUrl } : {}),
        });
      }
    }
  } catch {
    // Catalog load failure falls back cleanly to curated + preset defaults.
  }
  cachedAllModels = out;
  return out;
}

const PREFERRED_FREE_MODEL_ORDER: readonly string[] = [
  "big-pickle",
  "deepseek-v4.1-flash-free",
  "nemotron-3.5-super-vl-free",
  "mimo-v2.6-flash-free",
  "glm-5-free",
  "glm-5.3-flash-free",
  "kimi-k2.5-free",
  "minimax-m3.1-flash-free",
  "qwen3.6-plus-free",
  "flint-40b-free",
];

/**
 * Return OpenCode's public zero-cost models from `models-dev.snapshot.json`
 * (compatible with `apiKey: "public"` at `https://opencode.ai/inference/openai/v1`),
 * respecting `HZ_DISABLE_FREE_MODELS`.
 */
export function freePickerModels(env: NodeJS.ProcessEnv = process.env): CuratedModelOption[] {
  if (isFreeModelsDisabled(env)) return [];
  const list = allPickerModels().filter(
    (m) =>
      (m.wizardProviderId ?? m.provider).toLowerCase() === "opencode" &&
      m.isFree === true &&
      (!m.baseUrl || m.baseUrl.includes("/openai/v1")),
  );
  const rank = new Map(PREFERRED_FREE_MODEL_ORDER.map((id, idx) => [id, idx]));
  return [...list].sort(
    (a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999) || a.name.localeCompare(b.name),
  );
}

/**
 * Return ONLY models belonging to providers that are genuinely connected
 * (API key present in `env`, stored OAuth token, or Ollama if OLLAMA_HOST set).
 */
export function connectedPickerModels(
  env: NodeJS.ProcessEnv = process.env,
  currentProvider?: string,
): CuratedModelOption[] {
  const available = new Set<string>([...detectAvailableProviders(env), ...detectConfiguredPresets(env)]);
  const ollamaReady = Boolean(env.OLLAMA_HOST?.trim()) || currentProvider === "ollama";

  // Also detect any non-preset models.dev provider whose env var or OAuth token is set
  const connectedIds = new Set<string>(available);
  for (const p of allCatalogProviders()) {
    if (p.id === "ollama") {
      if (ollamaReady) connectedIds.add("ollama");
      continue;
    }
    if (isProviderPresetConfigured(p, env) || hasStoredOAuthToken(p.id)) {
      connectedIds.add(p.id.toLowerCase());
    }
  }

  const base = allPickerModels().filter((m) => {
    const pid = (m.wizardProviderId ?? m.provider).toLowerCase();
    if (pid === "ollama") return ollamaReady;
    return connectedIds.has(pid) && isModelProviderConfigured(m, available, env);
  });

  // Also include models from any extra connected models.dev provider outside PROVIDER_PRESETS
  const seen = new Set(base.map((m) => `${(m.wizardProviderId ?? m.provider).toLowerCase()}\0${m.id.toLowerCase()}`));
  const extra: CuratedModelOption[] = [];
  try {
    const catalog = loadCatalog();
    for (const pid of connectedIds) {
      if (findProviderPreset(pid)) continue;
      const entry = resolveAnyProvider(pid);
      const catProv = catalog.providers[pid];
      if (!entry || !catProv) continue;
      for (const [modelId, meta] of Object.entries(catProv.models)) {
        if (meta.status === "deprecated") continue;
        const key = `${pid}\0${modelId.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const ctx = meta.limit?.context ? `${Math.round(meta.limit.context / 1000)}k ctx` : entry.description;
        extra.push({
          provider: entry.id,
          providerName: entry.name,
          id: modelId,
          name: meta.name?.trim() || modelId,
          description: ctx,
          supportsThinking: Boolean(meta.capabilities?.reasoning),
          envVar: entry.envVar,
          wizardProviderId: entry.id,
          contextWindow: meta.limit?.context,
          modalities: normalizeModalities(meta.modalities?.input),
          isFree: isCatalogModelFree(meta),
          ...(meta.baseUrl ? { baseUrl: meta.baseUrl } : {}),
        });
      }
    }
  } catch {
    // Catalog optional
  }
  return [...base, ...extra];
}

const modelLabel = (m: CuratedModelOption): string => `${m.name} ${m.id} ${m.providerName} ${m.provider}`;

type ArrowPickerOutcome =
  | { kind: "select"; model: CuratedModelOption }
  | { kind: "connect"; providerId?: string }
  | { kind: "cancel" };

/** Arrow-key/filter modal for real TTYs with live provider status & Ctrl+P connect bridge. */
function runArrowModelPicker(
  stdin: NodeJS.ReadableStream,
  write: (s: string) => void,
  currentModel: string,
  currentProvider: string,
  env: NodeJS.ProcessEnv,
  initialQuery = "",
): Promise<ArrowPickerOutcome> {
  return new Promise((resolve) => {
    const input = stdin as NodeJS.ReadStream & { isRaw?: boolean; setRawMode?: (on: boolean) => void };
    const wasRaw = input.isRaw === true;
    const availableProviders = new Set<string>([...detectAvailableProviders(env), ...detectConfiguredPresets(env)]);
    const connectedModels = connectedPickerModels(env, currentProvider);
    const freeModels = freePickerModels(env);
    const catalogModels = allPickerModels();
    type PickerScope = "connected" | "free" | "all";
    let scope: PickerScope = connectedModels.length > 0 ? "connected" : freeModels.length > 0 ? "free" : "all";
    const activePool = (): readonly CuratedModelOption[] =>
      scope === "connected" ? connectedModels : scope === "free" ? freeModels : catalogModels;
    const persisted = loadModelPreferences();
    const favorites = new Set<string>(persisted.favorites);
    const recentOrder = new Map<string, number>(persisted.recent.map((id, idx) => [id, idx]));
    let state: ModelNavState = { query: initialQuery, index: 0 };
    let filtered = filterModelOptions(activePool(), state.query, modelLabel);
    let done = false;
    let altScreenEntered = false;

    const draw = (): void => {
      const pool = activePool();
      filtered = filterModelOptions(pool, state.query, modelLabel);
      if (state.query.trim() === "" && (favorites.size > 0 || recentOrder.size > 0)) {
        filtered = [...filtered].sort((a, b) => {
          const favDiff = Number(favorites.has(b.id)) - Number(favorites.has(a.id));
          if (favDiff !== 0) return favDiff;
          const ra = recentOrder.get(a.id) ?? 999;
          const rb = recentOrder.get(b.id) ?? 999;
          return ra - rb;
        });
      } else if (favorites.size > 0) {
        filtered = [...filtered].sort((a, b) => Number(favorites.has(b.id)) - Number(favorites.has(a.id)));
      }
      if (state.index >= filtered.length) state.index = 0;
      const scopeTag =
        scope === "connected"
          ? green("[connected]")
          : scope === "free"
            ? cyan("[free models]")
            : yellow("[all providers]");
      const width = Math.max(40, terminalWidth() - 1);
      const header =
        bold(cyan("◆ Select Model")) +
        ` ${scopeTag}` +
        dim(`  (${filtered.length}/${pool.length} · ↑/↓ · type · Tab scope · Ctrl+A connect · Ctrl+F fav · Esc)`);
      const lines = [
        truncate(header, width),
        truncate(
          `  current: ${bold(sanitizeDisplay(currentModel))} ${dim(`(${sanitizeDisplay(currentProvider)})`)}   search: ${state.query === "" ? dim("(type to filter)") : cyan(sanitizeDisplay(state.query))}`,
          width,
        ),
      ];
      if (connectedModels.length === 0) {
        lines.push(truncate(dim("  No API key connected yet — press Ctrl+A to connect a provider, or pick a Free model below."), width));
      }
      lines.push("");
      const pageSize = 14;
      const start = Math.max(0, Math.min(state.index - Math.floor(pageSize / 2), Math.max(0, filtered.length - pageSize)));
      const shown = filtered.slice(start, start + pageSize);
      for (let i = 0; i < shown.length; i += 1) {
        const globalIdx = start + i;
        const m = shown[i]!;
        const isCurrent = m.id === currentModel;
        const isSel = globalIdx === state.index;
        const ready = m.isFree === true || isModelProviderConfigured(m, availableProviders, env);
        const badge = isCurrent ? green("● active") : m.isFree ? cyan("★ free  ") : ready ? cyan("○ ready ") : dim("○ key   ");
        const fav = favorites.has(m.id) ? yellow(" ★") : "";
        const think = m.supportsThinking ? cyan(" [thinking]") : "";
        const rail = isSel ? cyan("┃") : dim("┃");
        const cleanName = sanitizeDisplay(m.name);
        const cleanProvider = sanitizeDisplay(m.providerName);
        const hasProviderTag = cleanName.toLowerCase().includes(`(${cleanProvider.toLowerCase()})`);
        const providerTag = hasProviderTag ? "" : ` (${cleanProvider})`;
        const cleanId = sanitizeDisplay(m.id);
        const row = isSel
          ? `${rail} ${badge}  \u001b[7m ${cleanName}${providerTag} \u001b[27m${fav} ${dim(cleanId)}${think}`
          : `${rail} ${badge}  ${cleanName}${fav} ${dim(`${providerTag.trim()}${providerTag ? " " : ""}${cleanId}`)}${think}`;
        lines.push(truncate(row, width));
      }
      if (start + shown.length < filtered.length) lines.push(dim(`┃  … +${filtered.length - (start + shown.length)} more`));
      if (filtered.length === 0) {
        lines.push(
          dim(
            scope === "connected" && connectedModels.length === 0
              ? "┃  no providers connected yet — press Ctrl+A to connect a provider, or Tab to browse Free / All"
              : "┃  no matching models — press Tab to switch scope or Ctrl+A to connect a provider",
          ),
        );
      }
      write(`\x1b[H\x1b[J${lines.join("\n")}`);
    };

    const onEnd = (): void => finish({ kind: "cancel" });
    const onSigint = (): void => finish({ kind: "cancel" });

    const restore = (): void => {
      try {
        input.setRawMode?.(wasRaw);
      } finally {
        write(altScreenEntered ? "\x1b[?2026l\x1b[?25h\x1b[?1049l" : "\x1b[?2026l\x1b[?25h");
      }
    };
    const disposeGuard = registerTerminalRestore(restore);

    const finish = (outcome: ArrowPickerOutcome): void => {
      if (done) return;
      done = true;
      disposeGuard();
      input.removeListener("keypress", onKey);
      input.removeListener("end", onEnd);
      input.removeListener("close", onEnd);
      process.removeListener("SIGINT", onSigint);
      restore();
      resolve(outcome);
    };

    const onKey = (_str: string, key: readline.Key | undefined): void => {
      if (key === undefined) return;
      if (key.name === "escape" || (key.ctrl === true && key.name === "c")) return finish({ kind: "cancel" });
      if (key.name === "tab") {
        scope = scope === "connected" ? (freeModels.length > 0 ? "free" : "all") : scope === "free" ? "all" : "connected";
        state = { ...state, index: 0 };
        draw();
        return;
      }
      if (key.ctrl === true && (key.name === "p" || key.name === "a")) {
        const current = filtered[state.index];
        return finish({ kind: "connect", providerId: current?.wizardProviderId ?? current?.provider });
      }
      if (key.ctrl === true && key.name === "f") {
        const current = filtered[state.index];
        if (current) {
          const res = toggleFavoriteModel(current.id);
          favorites.clear();
          for (const id of res.favorites) favorites.add(id);
          draw();
        }
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const picked = filtered[state.index];
        if (picked) recordRecentModel(picked.id);
        return finish(picked ? { kind: "select", model: picked } : { kind: "cancel" });
      }
      if (key.name === "up" || key.name === "down" || key.name === "home" || key.name === "end") {
        state = { ...state, index: moveModelIndex(state, key.name, filtered.length) };
        draw();
        return;
      }
      if (key.name === "backspace") {
        state = updateModelQuery(state, "\x7f");
        draw();
        return;
      }
      if (typeof key.sequence === "string" && key.sequence.length === 1 && !key.ctrl && !key.meta) {
        state = updateModelQuery(state, key.sequence);
        draw();
      }
    };

    try {
      input.setRawMode?.(true);
      input.resume?.();
      readline.emitKeypressEvents(input);
      write("\x1b[?1049h\x1b[?25l");
      altScreenEntered = true;
      input.on("keypress", onKey);
      input.once("end", onEnd);
      input.once("close", onEnd);
      process.once("SIGINT", onSigint);
      draw();
    } catch {
      finish({ kind: "cancel" });
    }
  });
}

export async function runInteractiveModelPicker(
  runtime: Runtime,
  renderer: { notice: (msg: string) => void },
  opts: {
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    env?: NodeJS.ProcessEnv;
    autoConnect?: boolean;
    runConnect?: ConnectWizardFn;
  } = {},
): Promise<{ switched: boolean; connected?: boolean; model?: string; provider?: string }> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const env = opts.env ?? process.env;
  const runConnect = opts.runConnect ?? runAuthWizard;
  const write = (s: string) => stdout.write(s);

  const availableProviders = new Set<string>(detectAvailableProviders(env));
  const currentModel = runtime.model;
  const currentProvider = (runtime as { providerName?: string }).providerName ?? "openai";

  const arrowCapable = Boolean(
    (stdin as NodeJS.ReadStream).isTTY && (stdout as NodeJS.WriteStream).isTTY && typeof (stdin as NodeJS.ReadStream).setRawMode === "function",
  );
  const shouldAutoConnect = opts.autoConnect === true || (arrowCapable && opts.autoConnect !== false);

  // Only print the numbered scrollback list when falling back to non-arrow readline mode;
  // arrow-capable terminals open the clean alt-screen selector directly without scrollback spam.
  if (!arrowCapable) {
    write("\n" + bold(cyan("◆ HorizonCode Model Selector")) + " · Switch Model & Provider\n");
    write(dim(`  Current: ${bold(cyan(sanitizeDisplay(currentModel)))} (${sanitizeDisplay(currentProvider)})\n`));
    write(dim(`  Detected Providers with keys: ${Array.from(availableProviders).map(sanitizeDisplay).join(", ") || "none"}\n\n`));

    CURATED_MODELS.forEach((m, idx) => {
      const isCurrent = m.id === currentModel;
      const isConfigured = isModelProviderConfigured(m, availableProviders, env);
      const marker = isCurrent ? green("● [active]") : isConfigured ? cyan("○ [ready] ") : yellow("⚠ [no key]");
      const num = bold(`[${idx + 1}]`.padEnd(5));
      const title = bold(sanitizeDisplay(m.name).padEnd(30));
      const prov = dim(`(${sanitizeDisplay(m.providerName)})`.padEnd(16));
      const desc = dim(sanitizeDisplay(m.description));
      const think = m.supportsThinking ? cyan(" [thinking]") : "";
      write(`  ${num} ${marker} ${title} ${prov} ${desc}${think}\n`);
    });

    write(`  ${bold("[C]".padEnd(5))} ${cyan("Custom Model ID")} ${dim("Type an exact provider model identifier")}\n`);
    write(`  ${bold("[K]".padEnd(5))} ${cyan("Connect Provider")} ${dim("Add or update an API key in-TUI (/connect)")}\n`);
    write(`  ${bold("[0]".padEnd(5))} ${dim("Cancel / Keep current")}\n\n`);
  }

  const rl = arrowCapable
    ? undefined
    : readline.createInterface({
        input: stdin,
        output: stdout,
        terminal: Boolean((stdout as NodeJS.WriteStream).isTTY),
      });

  const question = (prompt: string): Promise<string> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (val: string): void => {
        if (settled) return;
        settled = true;
        rl!.off("close", onCancel);
        rl!.off("SIGINT", onCancel);
        resolve(val);
      };
      const onCancel = (): void => done("");
      rl!.once("close", onCancel);
      rl!.once("SIGINT", onCancel);
      rl!.question(prompt, (ans) => done(ans.trim()));
    });

  try {
    let selectedOption: CuratedModelOption | undefined;
    let targetModel = "";
    let targetProvider = "";
    let connectedViaWizard = false;

    if (arrowCapable) {
      let initialQuery = "";
      while (true) {
        const outcome = await runArrowModelPicker(stdin, write, runtime.model, (runtime as { providerName?: string }).providerName ?? currentProvider, env, initialQuery);
        if (outcome.kind === "cancel") {
          renderer.notice("model unchanged");
          return { switched: false };
        }
        if (outcome.kind === "connect") {
          const authRes = await runConnect({ stdin, stdout, providerId: outcome.providerId });
          if (authRes.configured && authRes.provider) {
            connectedViaWizard = true;
            initialQuery = authRes.provider;
            continue;
          }
          continue;
        }
        selectedOption = outcome.model;
        targetModel = outcome.model.id;
        targetProvider = outcome.model.wizardProviderId ?? outcome.model.provider;
        break;
      }
    } else {
      const choiceStr = await question(bold(`❯ Select model [1-${CURATED_MODELS.length}, C for custom, K to connect, 0 to cancel]: `));

      if (choiceStr === "0" || choiceStr === "") {
        renderer.notice("model unchanged");
        return { switched: false };
      }

      if (choiceStr.toLowerCase() === "k") {
        rl?.close();
        const authRes = await runConnect({ stdin, stdout });
        if (authRes.configured && authRes.provider) {
          const connectProvider = (runtime as { connectProvider?: ConnectProviderFn }).connectProvider;
          if (typeof connectProvider === "function") {
            const live = connectProvider.call(runtime, authRes.provider, {
              model: authRes.defaultModel,
              envVar: authRes.envVar,
            });
            renderer.notice(`connected ${live.provider} · model → ${bold(cyan(live.model))}`);
            return { switched: true, connected: true, model: live.model, provider: live.provider };
          }
        }
        renderer.notice("model unchanged");
        return { switched: false };
      }

      if (choiceStr.toLowerCase() === "c") {
        targetModel = await question(bold("❯ Enter model identifier: "));
        if (!targetModel) {
          renderer.notice("model unchanged");
          return { switched: false };
        }
      } else {
        const idx = parseInt(choiceStr, 10);
        if (isNaN(idx) || idx < 1 || idx > CURATED_MODELS.length) {
          renderer.notice("invalid selection — model unchanged");
          return { switched: false };
        }
        selectedOption = CURATED_MODELS[idx - 1]!;
        targetModel = selectedOption.id;
        targetProvider = selectedOption.wizardProviderId ?? selectedOption.provider;
      }
    }

    // Auto-connect bridge: when the selected provider has no key configured yet,
    // launch the in-TUI connect wizard directly and hot-swap live without restart.
    const refreshedAvailable = new Set<string>(detectAvailableProviders(env));
    if (selectedOption && !isModelProviderConfigured(selectedOption, refreshedAvailable, env) && shouldAutoConnect) {
      rl?.close();
      const authRes = await runConnect({
        stdin,
        stdout,
        providerId: selectedOption.wizardProviderId ?? selectedOption.provider,
      });
      if (!authRes.configured || !authRes.provider) {
        renderer.notice("connect cancelled — model unchanged");
        return { switched: false };
      }
      connectedViaWizard = true;
      const connectProvider = (runtime as { connectProvider?: ConnectProviderFn }).connectProvider;
      if (typeof connectProvider === "function") {
        const live = connectProvider.call(runtime, authRes.provider, {
          model: targetModel,
          envVar: authRes.envVar ?? selectedOption.envVar,
        });
        renderer.notice(`connected ${live.provider} · model → ${bold(cyan(live.model))}`);
        return { switched: true, connected: true, model: live.model, provider: live.provider };
      }
    }

    // Live provider hot-swap when switching to a configured different provider (e.g. mock -> nvidia)
    const connectProvider = (runtime as { connectProvider?: ConnectProviderFn }).connectProvider;
    const providerConfiguredNow = selectedOption
      ? isModelProviderConfigured(selectedOption, new Set<string>(detectAvailableProviders(env)), env)
      : false;
    if (
      selectedOption &&
      providerConfiguredNow &&
      typeof connectProvider === "function" &&
      currentProvider !== selectedOption.provider
    ) {
      const live = connectProvider.call(runtime, selectedOption.wizardProviderId ?? selectedOption.provider, {
        model: targetModel,
        envVar: selectedOption.envVar,
      });
      renderer.notice(`provider → ${live.provider} · model → ${bold(cyan(live.model))}`);
      return { switched: true, connected: connectedViaWizard || undefined, model: live.model, provider: live.provider };
    }

    const setModel = (runtime as { setModel?: (m: string) => unknown }).setModel;
    if (typeof setModel === "function") {
      const applied = await Promise.resolve(setModel.call(runtime, targetModel));
      const finalModel = typeof applied === "string" && applied !== "" ? applied : targetModel;
      renderer.notice(`model \u2192 ${bold(cyan(finalModel))}${targetProvider ? ` (${targetProvider})` : ""}`);
      return { switched: true, connected: connectedViaWizard || undefined, model: finalModel, provider: targetProvider };
    }

    renderer.notice("runtime does not support dynamic model switching in this session");
    return { switched: false };
  } finally {
    rl?.close();
  }
}
