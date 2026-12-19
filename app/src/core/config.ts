/**
 * config.ts — the runtime's settings, resolved once at startup.
 *
 * Precedence: environment > the user config file (`~/.config/horizon/config.json`
 * canonical, or `~/.hzcode/config.json` when that tree exists — honoured in
 * place, see paths.ts) > defaults.
 *
 * The default provider is `mock`, so `hzcode` starts a working chat with no
 * configuration at all. A provider-specific key in the environment
 * (ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / GOOGLE_API_KEY) is
 * treated as configuration of that provider, but it never overrides an
 * explicitly chosen one. Ollama needs no key at all: it is a local server.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { withEffectR170BunMutationFenceSync } from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { metricContract } from "./metrics";
import { homedir } from "node:os";
import * as path from "node:path";
import type { Credential, RunBudget } from "../contracts";
import { credentialFromStore } from "./auth/store";
import {
  catalogDefaultModel,
  catalogModel,
  loadCatalog,
  SUPPORTED_CATALOG_PROTOCOLS,
  type CatalogProvider,
  type CatalogProviderProtocol,
  type LoadedCatalog,
} from "./catalog/catalog";
import { randomBytes } from "node:crypto";
import { stateRoot, userConfigDir } from "./paths";
import { maskSecrets } from "./compaction";
import type { PermissionMode } from "./permission-mode";
import { autonomyPresetError, parseAutonomyPreset } from "./autonomy-presets";
import { parsePermissionMode, permissionModeError } from "./permission-mode";
import { parseLintConfig, type LintConfig } from "./lint-commands";
import {
  noticeUntrustedWorkspaceMcp,
  noticeUntrustedWorkspaceProviders,
  resolveWorkspaceMcpConfigTrust,
  resolveWorkspaceProvidersConfigTrust,
  workspaceMcpConfigFile,
  workspaceProvidersConfigFile,
} from "./trust";
import {
  parseConfigClassFields,
  type ResolvedConfigClass,
} from "./config-class-keys";
import { resolveAnyProvider } from "./provider-presets";

export type ProviderName = "anthropic" | "openai" | "google" | "nvidia" | "ollama" | "azure" | "bedrock" | "mock";

export const PROVIDER_NAMES: readonly ProviderName[] = ["anthropic", "openai", "google", "nvidia", "ollama", "azure", "bedrock", "mock"];

/**
 * Model used when nothing else is configured, per provider.
 *
 * FEAT-003 (spec §5.4): the default model for a built-in provider now resolves
 * through the model catalog (`catalog/catalog.ts`) — `catalogDefaultModel`. This
 * map is kept as the OFFLINE FALLBACK, used only when the catalog lacks the
 * provider. The curated catalog snapshot carries these exact ids, so a resolved
 * default equals the fallback here; the values MUST stay byte-identical (the
 * config/providers-expansion tests assert `config.model === DEFAULT_MODELS.<p>`
 * and the literal strings). Capabilities/limits are DATA read from the catalog,
 * never inferred from the id.
 */
export const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: "claude-sonnet-4-5",
  openai: "gpt-4o-mini",
  google: "gemini-2.5-flash",
  // models.dev's current NVIDIA default; the catalog snapshot also carries it.
  nvidia: "minimaxai/minimax-m3.1-flash",
  ollama: "llama3.1",
  // Azure: the model slot holds the DEPLOYMENT name (user-defined per resource).
  azure: "gpt-4o-mini",
  bedrock: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  mock: "mock-1",
};

/**
 * The default model for a BUILT-IN provider: the catalog's default when it knows
 * the provider, else the historical hardcoded fallback. Pure; the catalog is
 * injectable so tests can pin it without touching the environment.
 */
export function builtinDefaultModel(provider: ProviderName, catalog: LoadedCatalog = loadCatalog()): string {
  return catalogDefaultModel(catalog, provider) ?? DEFAULT_MODELS[provider];
}

/** Endpoint root used when nothing else is configured. `mock` has no endpoint. */
export const DEFAULT_BASE_URLS: Record<Exclude<ProviderName, "mock">, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  google: "https://generativelanguage.googleapis.com",
  // NVIDIA NIM is OpenAI-chat compatible; openai.ts appends /chat/completions
  // to a base that already ends in /v1 (openAiChatCompletionsUrl).
  nvidia: "https://integrate.api.nvidia.com/v1",
  ollama: "http://127.0.0.1:11434",
  // Placeholder resource host; users point HZ_BASE_URL at their own resource.
  azure: "https://resource.openai.azure.com",
  bedrock: "https://bedrock-runtime.us-east-1.amazonaws.com",
};

export interface HzConfig {
  /**
   * The selected provider id. A built-in `ProviderName`, or a registered id
   * (any slug) when `providers` names one — the `string` arm keeps the field
   * open for registry ids without losing autocomplete on the built-ins.
   */
  provider: ProviderName | (string & {});
  model: string;
  baseUrl?: string;
  apiKey?: string;
  /** NF-073 run budgets from the environment; absent keys stay unlimited. */
  budget?: RunBudget;
  /**
   * MCP servers, v1 reduced form (docs/09 §4.7). User-config entries always
   * eligible; workspace `mcp.json` may merge only when digests match
   * `trust.json` (rulings 105/113 — see `trust.ts` / `augmentConfigWithTrustedWorkspace`).
   * Entries that do not parse are skipped and named in `rejected`; a malformed
   * entry must never stop the chat from starting.
   */
  mcp?: McpConfig;
  /**
   * User-declared providers, v1 reduced form (docs/15 §3.1). User-config entries
   * plus trusted workspace `providers.json` (same trust gate as MCP). A
   * malformed entry is a named skip (`providers.rejected`), never a startup failure.
   */
  providers?: ProviderRegistry;
  /**
   * The registered provider the configuration selected, resolved against the
   * environment. Present only when `provider` names a registry entry; built-ins
   * leave it undefined and are handled by `makeProvider`'s switch.
   */
  resolved?: ResolvedProvider;
  /** Active text tool protocol (`HZ_TOOL_FORMAT` or registry `toolFormat`). */
  toolFormat?: ToolFormat;
  /**
   * Language servers, default OFF (docs/09 §4.7). As with MCP, only entries
   * from the USER config file are eligible: a language server runs with the
   * user's authority, so a workspace cannot name one. With no `lsp` section the
   * value is undefined and nothing is started. Entries that do not parse are
   * skipped and named in `rejected`; a malformed entry never stops the chat
   * from starting. The server list is pure config DATA — no command is baked in.
   */
  lsp?: LspConfig;
  /** F-3: user-supplied lint commands (USER config only). */
  lint?: LintConfig;
  /**
   * The starting permission mode (permission-mode.ts). USER config file only:
   * no workspace file is ever read for it, and a bypass/unknown value is
   * ignored and named in `permissionModeRejected` (never a startup failure).
   */
  permissionMode?: PermissionMode;
  permissionModeRejected?: string;
  /** HorizonCode-style autonomy preset → permission mode when `permissionMode` is absent. */
  autonomy?: string;
  autonomyRejected?: string;
  /**
   * Absolute workspace paths allowed to load workspace hooks (user config only).
   */
  trustedWorkspaceHooks?: string[];
  /** Persisted TUI theme (`dark` | `light` | `auto` | `mono`). User config only. */
  theme?: "dark" | "light" | "auto" | "mono";
  /** Turn-end bell prefs (user config only; env `HZ_NOTIFY_*` overrides). */
  notify?: NotifyConfig;
  /** User-only status-line script (stdin JSON, up to 5 lines). */
  statusLine?: { command: string; args?: string[] };
  /**
   * H-3 / ruling **484**: resolved `providerClass` / `modelClass` from user
   * config (short name or documented import path). Module path only — not a
   * dynamic plugin load. Absent when unset; rejections named below.
   */
  providerClass?: ResolvedConfigClass;
  modelClass?: ResolvedConfigClass;
  /**
   * H-4 / ruling **494**: resolved `formatMessageClass` (short name → built-in
   * FORMATTER DIALECT ID, not a module path). `makeProvider` selects a static
   * `MessageFormatter` from this; no dynamic import. Absent when unset (each
   * adapter then uses its native converter, byte-identical). Rejections named
   * below — startup never throws on a bad class spec.
   */
  formatMessageClass?: ResolvedConfigClass;
  formatMessageClassRejected?: string;
  providerClassRejected?: string;
  modelClassRejected?: string;
  /** Where the values came from, for the banner and for debugging. */
  sources: {
    provider: "env" | "file" | "detected" | "default";
    model: "env" | "file" | "default";
    baseUrl: "env" | "file" | "default";
    apiKey: "env" | "file" | "none";
  };
}

/**
 * One configured MCP server. Exactly one transport: stdio (`command`) or
 * Streamable HTTP (`url`, ruling **1292** — ambient-Bun only, refused under
 * EffectHost-on until a kernel HTTP executor exists).
 */
export interface McpServerConfig {
  /** The slug that namespaces this server's tools: `[a-z0-9-]+`. */
  id: string;
  /** The program to start (spawned through the one owned-spawn path). Stdio form only. */
  command?: string;
  args?: string[];
  /** Extra environment entries for the child; hzcode's env is scrubbed first. */
  env?: Record<string, string>;
  cwd?: string;
  /** Streamable HTTP endpoint (`https://…/mcp`). HTTP form only. */
  url?: string;
  /** Extra HTTP headers for the HTTP form (e.g. authorization). */
  headers?: Record<string, string>;
}

/** The parsed `mcp` config section: what to start, and what was skipped. */
export interface McpConfig {
  servers: McpServerConfig[];
  /** One readable line per entry that was malformed and skipped. */
  rejected: string[];
}

/**
 * The wire protocol a registered or catalog-backed provider speaks.
 * User `config.providers[]` v1 accepts `openai-chat`; catalog-backed providers
 * and `makeProvider()` dispatch across all five supported protocols additively.
 */
export type ProviderProtocol = CatalogProviderProtocol;

/**
 * One user-declared provider (docs/15 §3.1 ProviderContributionV1: "endpoint +
 * codec id, never code"). It names a host that speaks a known protocol; the
 * adapter is data, not code. USER-config only, mirroring the MCP authority rule
 * (a workspace may not name a provider that runs with the user's authority).
 */
export interface ProviderRegistryEntry {
  /** The slug that selects this provider (`[a-z0-9-]+`, not a built-in id). */
  id: string;
  /** The endpoint root; requests POST to `<baseUrl>/v1/chat/completions`. */
  baseUrl: string;
  /** The codec id; defaults to `openai-chat`, the only value in v1. */
  protocol: ProviderProtocol;
  /** The environment variable that carries the key, if the key is not inline. */
  envKey?: string;
  /** An inline key (lowest-friction; prefer `envKey` to keep keys out of files). */
  apiKey?: string;
  /** Candidate models; the first is the default when none is otherwise set. */
  models?: string[];
  /** Text tool protocol when the host has no native tools (v1: `xml` only). */
  toolFormat?: ToolFormat;
  /** OAuth PKCE endpoints for `hzcode login <id>` (user config only). */
  oauth?: ProviderOAuthEndpoints;
  /** V-15: vendor tool-id length limit (data, never vendor-id string matching). */
  toolIdMaxLength?: number;
  /** V-15: prefix kept when shortening tool ids; default empty. */
  toolIdPrefix?: string;
}

export interface ProviderOAuthEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  /** Optional confidential-client secret (`client_secret_post` on token exchange). */
  clientSecret?: string;
  scopes?: string[];
  callbackPath?: string;
  /** RFC 8628 device authorization endpoint (`hzcode login --device`). */
  deviceAuthorizationUrl?: string;
}

/** Provider tool-call encoding; XML (forge) plus Hermes/Qwen3/Harmony/Kimi/GLM/HorizonCode/Gemini dialects. */
export type ToolFormat =
  | "xml"
  | "hermes"
  | "qwen3"
  | "harmony"
  | "kimi"
  | "glm"
  | "deepseek"
  | "gemini"
  | "gemma"
  | "minimax"
  | "anthropic";

/** When the catalog marks `capabilities.tools: false`, use the XML tool protocol. */
export function toolFormatForCatalogModel(
  catalog: LoadedCatalog,
  provider: string,
  model: string,
): ToolFormat | undefined {
  const record = catalogModel(catalog, provider, model);
  if (record?.capabilities?.tools === false) return "xml";
  return undefined;
}

/** The parsed `providers` config section: what to offer, and what was skipped. */
export interface ProviderRegistry {
  providers: ProviderRegistryEntry[];
  /** One readable line per entry that was malformed and skipped. */
  rejected: string[];
}

/**
 * A registered provider, resolved against the environment: the endpoint, the
 * credential (from the entry or an env var, see `resolveRegistryCredential`) and
 * the default model. `makeProvider` turns this into the openai-compatible
 * adapter; `credential: { kind: "none" }` feeds the FEAT-001 missing-key path
 * when the entry needs a key it cannot find, or runs keyless when it declares no
 * key source at all (a local vLLM).
 */
export interface ResolvedProvider {
  /** The registered or catalog id; becomes the adapter's Provider.name. */
  name: string;
  baseUrl: string;
  protocol: ProviderProtocol;
  credential: Credential;
  /** Whether the entry declared a key source at all (apiKey/envKey/HZ_API_KEY/catalog env[]). */
  wantsKey: boolean;
  /** Candidate environment variable names (e.g. from catalog `provider.env[]`). */
  envKeys?: string[];
  /** Optional extra HTTP headers from catalog/model metadata. */
  headers?: Record<string, string>;
  toolFormat?: ToolFormat;
  oauth?: ProviderOAuthEndpoints;
  toolIdMaxLength?: number;
  toolIdPrefix?: string;
}

/** One configured language server (stdio only). */
export interface LspServerConfig {
  /** The slug that names this server: `[a-z0-9-]+`. */
  id: string;
  /** The program to start (spawned through the one owned-spawn path). */
  command: string;
  args?: string[];
  /** Extra environment entries for the child; hzcode's env is scrubbed first. */
  env?: Record<string, string>;
  /**
   * File extensions this server handles, WITHOUT the leading dot and
   * lowercased (e.g. `["ts", "tsx"]`). Non-empty.
   */
  extensions: string[];
  /** Files/dirs that mark the project root (e.g. `["tsconfig.json"]`). */
  rootMarkers?: string[];
}

/** The parsed `lsp` config section: what to start, and what was skipped. */
export interface LspConfig {
  servers: LspServerConfig[];
  /** One readable line per entry that was malformed and skipped. */
  rejected: string[];
}

export type EnvLike = Record<string, string | undefined>;

/** Persisted notification prefs (`docs/13` D15). User config only. */
export interface NotifyConfig {
  enabled?: boolean;
  bell?: boolean;
  sound?: boolean;
  desktop?: boolean;
  minMs?: number;
  onTurnComplete?: boolean;
  onApprovalNeeded?: boolean;
  onError?: boolean;
}

/**
 * Workspace-layer sentinel: inherit the user value for this key (mini-swe-agent
 * H-3 reduced). Only keys in `WORKSPACE_CONFIG_LAYER_KEYS` honour this in the
 * workspace `config.json` under the state root.
 */
export const CONFIG_UNSET = "__HZ_UNSET__";

/**
 * Keys a workspace file may layer over the user config (style only).
 * `permissionMode`/`autonomy` are user-only since ruling **1267**: a cloned
 * repo must never widen its own approval posture over the user's config.
 */
export const WORKSPACE_CONFIG_LAYER_KEYS = new Set(["theme", "toolFormat"]);

export function isConfigUnset(value: unknown): boolean {
  return value === CONFIG_UNSET;
}

interface ConfigFile {
  provider?: unknown;
  model?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  mcp?: unknown;
  lsp?: unknown;
  lint?: unknown;
  providers?: unknown;
  permissionMode?: unknown;
  autonomy?: unknown;
  /** `off` → `HZ_SANDBOX_CHILD_NET=off` on wrapped children (user config only). */
  sandboxChildNet?: unknown;
  /**
   * `default` | `require` → `HZ_EFFECT_HOST_KERNEL` when env unset at `createRuntime`
   * (ruling **340**; prototype spine — not full EffectHost).
   */
  effectHostKernel?: unknown;
  trustedWorkspaceHooks?: unknown;
  theme?: unknown;
  notify?: unknown;
  statusLine?: unknown;
  /** H-3/H-4 class-name keys (camel or snake); resolved in `loadConfig`. */
  providerClass?: unknown;
  provider_class?: unknown;
  modelClass?: unknown;
  model_class?: unknown;
  formatMessageClass?: unknown;
  format_message_class?: unknown;
}

/** `~/.config/horizon/config.json`, or `~/.hzcode/config.json` in place (paths.ts). */
export function defaultConfigPath(home: string = homedir()): string {
  return path.join(userConfigDir(home), "config.json");
}

/* --------------------------- user-owned env file -------------------------- */

/**
 * The ONLY env file hzcode loads: `<user config dir>/env`, owned by the user
 * and unreadable by group/other (0600 or tighter).
 *
 * A workspace `.env` is deliberately NOT read. Bun auto-loads it from the
 * process cwd, which would let a cloned repository choose HZ_KERNEL_BIN,
 * HZ_PROVIDER, HZ_BASE_URL, HZ_ANCHOR_KEY or HZ_SANDBOX_EXEC=0 — the trust
 * boundary itself. The launcher passes `--no-env-file`, and this function only
 * ever opens a path under the user's config directory that is outside the
 * workspace. Values already present in the real environment win.
 */
export interface UserEnvLoad {
  path: string;
  /** Variables actually written into the target. */
  loaded: string[];
  /** Why the file was not loaded, when it was present but refused. */
  skipped?: string;
}

export interface LoadUserEnvOptions {
  home?: string;
  workspace?: string;
  target?: EnvLike;
  platform?: NodeJS.Platform;
  /** Override the config directory (tests); defaults to the documented user config dir. */
  configDir?: string;
  /** Injectable `icacls` runner for Windows ACL verification (tests). */
  icaclsRunner?: (filePath: string) => string;
}

const WIN32_BROAD_PRINCIPALS = new Set([
  "everyone",
  "builtin\\users",
  "nt authority\\authenticated users",
  "authenticated users",
  "users",
  "builtin\\guests",
  "guests",
  "guest",
  "nt authority\\anonymous logon",
  "anonymous logon",
]);

/**
 * Parse `icacls <file>` output and return any broad (world/group-readable)
 * principals that hold a non-DENY ACE.
 */
export function parseIcaclsUnsafePrincipals(output: string): string[] {
  const unsafe: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || /^Successfully processed/i.test(line)) continue;
    // First line may be `<path> <PRINCIPAL>:<PERMS>`; continuation lines are `<PRINCIPAL>:<PERMS>`.
    const colon = line.lastIndexOf(":");
    if (colon <= 0) continue;
    const perms = line.slice(colon + 1).trim().toUpperCase();
    // Skip explicit DENY or no-access ACEs.
    if (perms.includes("(DENY)") || perms === "(N)") continue;
    const left = line.slice(0, colon).trim();
    // Extract the principal token at the end of `left` (accounting for spaces in e.g. `NT AUTHORITY\Authenticated Users`).
    let principal = left;
    const lowerLeft = left.toLowerCase();
    for (const candidate of WIN32_BROAD_PRINCIPALS) {
      if (lowerLeft === candidate || lowerLeft.endsWith(` ${candidate}`) || lowerLeft.endsWith(`\t${candidate}`)) {
        principal = left.slice(left.length - candidate.length);
        break;
      }
    }
    if (WIN32_BROAD_PRINCIPALS.has(principal.toLowerCase())) {
      unsafe.push(principal);
    }
  }
  return unsafe;
}

function checkWindowsEnvAcl(
  file: string,
  statMode: number,
  icaclsRunner?: (filePath: string) => string,
): string | undefined {
  if (icaclsRunner !== undefined || process.platform === "win32") {
    let output: string;
    try {
      output = icaclsRunner
        ? icaclsRunner(file)
        : execFileSync("icacls", [file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 3000 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `cannot verify Windows ACL via icacls: ${msg}`;
    }
    const unsafe = parseIcaclsUnsafePrincipals(output);
    if (unsafe.length > 0) {
      return `Windows ACL grants access to broad principal (${unsafe.join(", ")}); restrict ${file} with icacls`;
    }
    return undefined;
  }
  // Best-effort mode check when `platform: "win32"` is simulated on a non-Windows host without `icacls`.
  if ((statMode & 0o077) !== 0) {
    return "permissions are wider than 0600 on Windows fallback check";
  }
  return undefined;
}

function insideDir(dir: string, file: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === `"` && last === `"`) || (first === `'` && last === `'`)) return value.slice(1, -1);
  }
  return value;
}

export function loadUserEnvFile(opts: LoadUserEnvOptions = {}): UserEnvLoad {
  const home = opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const configDir = opts.configDir ?? (home === "" ? "" : userConfigDir(home));
  const file = configDir === "" ? "env" : path.join(configDir, "env");
  const target = opts.target ?? process.env;
  const platform = opts.platform ?? process.platform;

  if (configDir === "") return { path: file, loaded: [] };
  const workspaceIsHome =
    home !== "" &&
    opts.workspace !== undefined &&
    opts.configDir === undefined &&
    path.resolve(opts.workspace) === path.resolve(home);
  if (opts.workspace !== undefined && !workspaceIsHome && insideDir(opts.workspace, file)) {
    return { path: file, loaded: [], skipped: "the env file is inside the workspace" };
  }

  let stat;
  try {
    stat = lstatSync(file, { throwIfNoEntry: false });
  } catch (err) {
    return { path: file, loaded: [], skipped: `cannot stat ${file}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (stat === undefined) return { path: file, loaded: [] };
  // lstat semantics: a symlink is not a regular file here. Following one could
  // point back into the workspace, which is exactly what this boundary forbids.
  if (!stat.isFile()) return { path: file, loaded: [], skipped: "not a regular file (symlinks are refused)" };
  if (opts.workspace !== undefined && !workspaceIsHome) {
    try {
      const real = realpathSync(file);
      if (insideDir(opts.workspace, real)) {
        return { path: file, loaded: [], skipped: "the env file resolves inside the workspace" };
      }
    } catch {
      return { path: file, loaded: [], skipped: `cannot resolve realpath for ${file}` };
    }
  }
  if (platform !== "win32") {
    if ((stat.mode & 0o077) !== 0) {
      return { path: file, loaded: [], skipped: "permissions are wider than 0600 (chmod 600 it)" };
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && stat.uid !== uid) {
      return { path: file, loaded: [], skipped: `not owned by this user (uid ${stat.uid})` };
    }
  } else {
    const winReason = checkWindowsEnvAcl(file, stat.mode, opts.icaclsRunner);
    if (winReason !== undefined) {
      return { path: file, loaded: [], skipped: winReason };
    }
  }

  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return { path: file, loaded: [], skipped: `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}` };
  }

  const loaded: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line;
    const at = withoutExport.indexOf("=");
    if (at <= 0) continue;
    const key = withoutExport.slice(0, at).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    // An explicit environment variable always wins over the user file.
    if (target[key] !== undefined) continue;
    target[key] = unquote(withoutExport.slice(at + 1).trim());
    loaded.push(key);
  }
  return { path: file, loaded };
}

/**
 * Pure merge for the user env file (ruling **1299**): replace the first
 * `key=`/`export key=` line in place, else append (preserving the trailing
 * blank line shape of the sync writer). Shared by both save paths.
 */
export function mergeUserEnvContent(content: string | null, key: string, value: string): string {
  const lines = content === null ? [] : content.split(/\r?\n/);
  const quoted = `"${value.replace(/"/g, '\\"')}"`;
  const newLine = `${key}=${quoted}`;
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] as string).trim();
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const at = withoutExport.indexOf("=");
    if (at > 0 && withoutExport.slice(0, at).trim() === key) {
      lines[i] = newLine;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    if (lines.length > 0 && (lines[lines.length - 1] as string).trim() === "") {
      lines[lines.length - 1] = newLine;
      lines.push("");
    } else {
      lines.push(newLine);
      lines.push("");
    }
  }
  return lines.join("\n");
}

/**
 * Kernel-routed sibling of `saveUserEnvVar` (ruling **1299**): merges into
 * `<user config dir>/env` and lands the whole file through the `home.write`
 * OwnerLog route (ruling 1293) instead of the refused ambient write
 * (ruling 1175). The kernel resolves the config root itself; `opts.home`
 * only selects the TS-side merge read for custom-home embeddings.
 */
export async function saveUserEnvVarViaKernel(
  kernel: import("./kernel-client").KernelClient,
  key: string,
  value: string,
  opts: {
    home?: string;
    target?: EnvLike;
    sessionId?: string;
    effectId?: string;
    approve?: import("./home-write-route").HomeWriteRouteOpts["approve"];
  } = {},
): Promise<{ path: string; saved: boolean; error?: string }> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return { path: "", saved: false, error: `invalid environment variable name ${JSON.stringify(key)}` };
  }
  const home = opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const configDir = home === "" ? "" : userConfigDir(home);
  if (configDir === "") {
    return { path: "", saved: false, error: "cannot resolve user config directory" };
  }
  const file = path.join(configDir, "env");
  let current: string | null = null;
  try {
    current = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { path: file, saved: false, error: `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const merged = mergeUserEnvContent(current, key, value);
  const { tryKernelHomeWriteRoute } = await import("./home-write-route");
  const outcome = await tryKernelHomeWriteRoute(
    kernel,
    { relPath: "env", text: merged, effectId: opts.effectId ?? `user-env-${key}` },
    { approve: opts.approve, sessionId: opts.sessionId },
  );
  if (!outcome.ok) {
    return { path: file, saved: false, error: outcome.error ?? "home.write refused" };
  }
  (opts.target ?? process.env)[key] = value;
  return { path: file, saved: true };
}

/**
 * Saves or updates an environment variable in `<user config dir>/env`.
 * Enforces 0600 permissions, refuses symlinks, creates the directory 0700 if absent,
 * and sets the variable in target (default `process.env`).
 */
export function saveUserEnvVar(
  key: string,
  value: string,
  opts: { home?: string; configDir?: string; target?: EnvLike; platform?: NodeJS.Platform } = {},
): { path: string; saved: boolean; error?: string } {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return { path: "", saved: false, error: `invalid environment variable name ${JSON.stringify(key)}` };
  }
  const home = opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const configDir = opts.configDir ?? (home === "" ? "" : userConfigDir(home));
  if (configDir === "") {
    return { path: "", saved: false, error: "cannot resolve user config directory" };
  }
  const file = path.join(configDir, "env");
  // Ruling 1175: under EffectHost-on refuse ambient Bun home-path write (OwnerLog home route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    return {
      path: file,
      saved: false,
      error:
        "[effect-host-kernel] saveUserEnvVar refused: ambient Bun write blocked under EffectHost",
    };
  }
  const platform = opts.platform ?? process.platform;
  const target = opts.target ?? process.env;

  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    return { path: file, saved: false, error: `cannot create config directory: ${err instanceof Error ? err.message : String(err)}` };
  }

  let current: string | null = null;
  if (existsSync(file)) {
    let stat;
    try {
      stat = lstatSync(file);
    } catch (err) {
      return { path: file, saved: false, error: `cannot stat ${file}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!stat.isFile()) {
      return { path: file, saved: false, error: "not a regular file (symlinks are refused)" };
    }
    try {
      current = readFileSync(file, "utf8");
    } catch (err) {
      return { path: file, saved: false, error: `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const merged = mergeUserEnvContent(current, key, value);

  try {
    // P0-3/1047: Bun R170 fence keyed on home around user env file persist.
    withEffectR170BunMutationFenceSync(path.resolve(home || configDir), () => {
      writeFileSync(file, merged, { mode: 0o600 });
      if (platform !== "win32") {
        chmodSync(file, 0o600);
      }
    });
    target[key] = value;
    return { path: file, saved: true };
  } catch (err) {
    return { path: file, saved: false, error: `cannot write ${file}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Infer `HOME` from `~/.config/horizon/config.json` so catalog cache is test-hermetic. */
function homeFromConfigPath(file: string): string | undefined {
  if (!file.endsWith(`${path.sep}config.json`)) return undefined;
  const appDir = path.dirname(file);
  const appName = path.basename(appDir);
  if (appName !== "horizon" && appName !== "hzcode") return undefined;
  return path.dirname(path.dirname(appDir));
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Environment budget fields: a non-negative number, else absent. 0 = unlimited. */
function envNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

function parseTrustedWorkspaceHooks(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim() !== "") out.push(path.resolve(item.trim()));
  }
  return out.length > 0 ? out : undefined;
}

function parseTheme(value: unknown): HzConfig["theme"] | undefined {
  const t = str(value);
  if (t === "dark" || t === "light" || t === "auto" || t === "mono") return t;
  return undefined;
}

function parseStatusLine(value: unknown): HzConfig["statusLine"] | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const command = str(o.command);
  if (command === undefined) return undefined;
  const args = Array.isArray(o.args) ? o.args.map((a) => (typeof a === "string" ? a : "")).filter((a) => a !== "") : undefined;
  return { command, ...(args && args.length > 0 ? { args } : {}) };
}

function parseNotify(value: unknown): NotifyConfig | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const bool = (v: unknown): boolean | undefined => (v === true ? true : v === false ? false : undefined);
  const enabled = bool(o.enabled);
  const bell = bool(o.bell);
  const sound = bool(o.sound);
  const desktop = bool(o.desktop);
  const onTurnComplete = bool(o.onTurnComplete);
  const onApprovalNeeded = bool(o.onApprovalNeeded);
  const onError = bool(o.onError);
  const minMs = typeof o.minMs === "number" && Number.isFinite(o.minMs) ? Math.max(0, Math.floor(o.minMs)) : undefined;
  const out: NotifyConfig = {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(bell !== undefined ? { bell } : {}),
    ...(sound !== undefined ? { sound } : {}),
    ...(desktop !== undefined ? { desktop } : {}),
    ...(minMs !== undefined ? { minMs } : {}),
    ...(onTurnComplete !== undefined ? { onTurnComplete } : {}),
    ...(onApprovalNeeded !== undefined ? { onApprovalNeeded } : {}),
    ...(onError !== undefined ? { onError } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Under-admission (ruling 594): Guard `fs.write` on the user config path before
 * theme/notify persist. `home` is the admit root.
 */
export async function admitUserConfigWrite(home: string = homedir()): Promise<string | undefined> {
  const { admitPredsOutWrite } = await import("./preds-writer");
  const refused = await admitPredsOutWrite(defaultConfigPath(home), home);
  if (refused === undefined) return undefined;
  return refused
    .replace(/^preds write refused:/, "user-config refused:")
    .replace(/^preds write denied/, "user-config denied")
    .replace(/^preds fs\.write requires approval/, "user-config fs.write requires approval");
}

/**
 * Kernel route registration (ruling 1398): set by createRuntime when a
 * KernelClient exists. Sync theme/notify persists delegate to a serialized
 * async home.write chain (best-effort, mirrors ruling 1394).
 */
let userConfigRoute: { kernel: import("./kernel-client").KernelClient; opts: import("./home-write-route").HomeWriteRouteOpts } | undefined;
let userConfigWriteChain: Promise<void> = Promise.resolve();

export function setUserConfigRoute(
  kernel: import("./kernel-client").KernelClient,
  opts: import("./home-write-route").HomeWriteRouteOpts = {},
): void {
  userConfigRoute = { kernel, opts };
}

export function clearUserConfigRouteForTests(): void {
  userConfigRoute = undefined;
}

/** Drain pending routed user-config writes (tests / shutdown). */
export function flushUserConfigWrites(): Promise<void> {
  return userConfigWriteChain;
}

function trustedUserConfigRoute(): { kernel: import("./kernel-client").KernelClient; opts: import("./home-write-route").HomeWriteRouteOpts } | undefined {
  return userConfigRoute !== undefined && userConfigRoute.kernel.mode === "trusted" && effectHostKernelMode(process.env) !== "off"
    ? userConfigRoute
    : undefined;
}
/** Merge `theme` into the user config file (user config only). */
export async function persistThemeMode(mode: HzConfig["theme"], home: string = homedir()): Promise<string | undefined> {
  if (mode === undefined) return undefined;
  // Ruling 1398: trusted registered kernel lands via serialized home.write chain.
  const themeRoute = trustedUserConfigRoute();
  if (themeRoute !== undefined) {
    const k = themeRoute.kernel;
    const routeOpts = themeRoute.opts;
    const m = mode;
    const h = home;
    userConfigWriteChain = userConfigWriteChain.then(async () => {
      try {
        await persistThemeModeViaKernel(k, m, h, routeOpts);
      } catch {
        /* best effort */
      }
    });
    return undefined;
  }
  // Ruling 1173: under EffectHost-on refuse ambient Bun home-path write (OwnerLog home route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    return "[effect-host-kernel] persistThemeMode refused: ambient Bun write blocked under EffectHost";
  }
  const refused = await admitUserConfigWrite(home);
  if (refused !== undefined) return refused;
  const file = defaultConfigPath(home);
  let current: ConfigFile = {};
  try {
    current = readConfigFile(file) as ConfigFile;
  } catch {
  }
  const next = { ...current, theme: mode };
  // P0-3/1042: Bun R170 fence keyed on home around user config persist.
  withEffectR170BunMutationFenceSync(path.resolve(home), () => {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  });
  return undefined;
}

/** Merge `notify` into the user config file (user config only). */
export async function persistNotifyConfig(notify: NotifyConfig, home: string = homedir()): Promise<string | undefined> {
  // Ruling 1398: trusted registered kernel lands via serialized home.write chain.
  const notifyRoute = trustedUserConfigRoute();
  if (notifyRoute !== undefined) {
    const k = notifyRoute.kernel;
    const routeOpts = notifyRoute.opts;
    const n = notify;
    const h = home;
    userConfigWriteChain = userConfigWriteChain.then(async () => {
      try {
        await persistNotifyConfigViaKernel(k, n, h, routeOpts);
      } catch {
        /* best effort */
      }
    });
    return undefined;
  }
  // Ruling 1173: under EffectHost-on refuse ambient Bun home-path write (OwnerLog home route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    return "[effect-host-kernel] persistNotifyConfig refused: ambient Bun write blocked under EffectHost";
  }
  const refused = await admitUserConfigWrite(home);
  if (refused !== undefined) return refused;
  const file = defaultConfigPath(home);
  let current: ConfigFile = {};
  try {
    current = readConfigFile(file) as ConfigFile;
  } catch {
  }
  const next = { ...current, notify };
  withEffectR170BunMutationFenceSync(path.resolve(home), () => {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  });
  return undefined;
}

/**
 * Shared kernel-routed user-config merge persist (ruling 1376, closes
 * 1173 OPEN): admit-gated; merged JSON lands via the OwnerLog `home.write`
 * route. A custom `home` outside the routed dir refuses honestly.
 */
async function persistUserConfigMergeViaKernel(
  kernel: import("./kernel-client").KernelClient,
  home: string,
  merge: (current: ConfigFile) => ConfigFile,
  label: string,
  opts: import("./home-write-route").HomeWriteRouteOpts & { effectId?: string } = {},
): Promise<string | undefined> {
  const refused = await admitUserConfigWrite(home);
  if (refused !== undefined) return refused;
  const file = defaultConfigPath(home);
  const rel = path.relative(userConfigDir(path.resolve(home)), file);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return `[effect-host-kernel] ${label}ViaKernel refused: config outside the routed user config dir`;
  }
  let current: ConfigFile = {};
  try {
    current = readConfigFile(file) as ConfigFile;
  } catch {
    /* fall through with {} — mirrors sync merge */
  }
  const next = merge(current);
  const { tryKernelHomeWriteRoute } = await import("./home-write-route");
  const outcome = await tryKernelHomeWriteRoute(
    kernel,
    { relPath: rel, text: `${JSON.stringify(next, null, 2)}\n`, effectId: opts.effectId ?? `${label}-${randomBytes(8).toString("hex")}` },
    opts,
  );
  if (!outcome.ok) {
    return `[effect-host-kernel] ${label} kernel write refused: ${outcome.error ?? "home.write refused"}`;
  }
  return undefined;
}

/** Kernel-routed theme persist (ruling 1376, closes 1173 theme OPEN). */
export async function persistThemeModeViaKernel(
  kernel: import("./kernel-client").KernelClient,
  mode: HzConfig["theme"],
  home: string = homedir(),
  opts: import("./home-write-route").HomeWriteRouteOpts & { effectId?: string } = {},
): Promise<string | undefined> {
  if (mode === undefined) return undefined;
  return persistUserConfigMergeViaKernel(kernel, home, (current) => ({ ...current, theme: mode }), "persistThemeMode", opts);
}

/** Kernel-routed notify persist (ruling 1376, closes 1173 notify OPEN). */
export async function persistNotifyConfigViaKernel(
  kernel: import("./kernel-client").KernelClient,
  notify: NotifyConfig,
  home: string = homedir(),
  opts: import("./home-write-route").HomeWriteRouteOpts & { effectId?: string } = {},
): Promise<string | undefined> {
  return persistUserConfigMergeViaKernel(kernel, home, (current) => ({ ...current, notify }), "persistNotifyConfig", opts);
}
function normalizeProvider(value: string | undefined): ProviderName | undefined {
  if (!value) return undefined;
  const lower = value.toLowerCase();
  return lower === "anthropic" || lower === "openai" || lower === "google" || lower === "nvidia" || lower === "ollama" || lower === "azure" || lower === "bedrock" || lower === "mock"
    ? lower
    : undefined;
}

/** The slug an MCP server id must match so the tool-name grammar round-trips. */
const MCP_SERVER_ID = /^[a-z0-9-]+$/;

/**
 * Validate one `mcp.servers[]` entry. Returns the normalized server, or a
 * readable reason string — never throws: a malformed entry is a skip that gets
 * named (the manager emits it as a notice), not a startup failure.
 */
export function parseMcpServer(value: unknown, index: number): McpServerConfig | string {
  const where = `mcp.servers[${index}]`;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `${where} is not an object`;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id === "" || !MCP_SERVER_ID.test(id)) {
    return `${where}.id must match [a-z0-9-] (got ${JSON.stringify(raw.id ?? null)})`;
  }
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  let url: string | undefined;
  if (raw.url !== undefined) {
    if (typeof raw.url !== "string" || raw.url.trim() === "") return `${where}.url must be a non-empty string`;
    url = raw.url.trim();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return `${where}.url must be a valid http(s) URL`;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `${where}.url must be an http(s) URL`;
    }
    if (command !== "") return `${where} must specify only one of url (HTTP) or command (stdio), not both`;
  } else if (command === "") {
    return `${where}.command must be a non-empty string`;
  }
  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined) {
    if (raw.headers === null || typeof raw.headers !== "object" || Array.isArray(raw.headers)) {
      return `${where}.headers must be an object of strings`;
    }
    for (const [key, item] of Object.entries(raw.headers as Record<string, unknown>)) {
      if (typeof item !== "string") return `${where}.headers.${key} must be a string`;
    }
    headers = { ...(raw.headers as Record<string, string>) };
  }
  let args: string[] | undefined;
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== "string")) {
      return `${where}.args must be an array of strings`;
    }
    args = raw.args as string[];
  }
  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (raw.env === null || typeof raw.env !== "object" || Array.isArray(raw.env)) {
      return `${where}.env must be an object of strings`;
    }
    for (const [key, item] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof item !== "string") return `${where}.env.${key} must be a string`;
    }
    env = { ...(raw.env as Record<string, string>) };
  }
  let cwd: string | undefined;
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== "string" || raw.cwd.trim() === "") return `${where}.cwd must be a non-empty string`;
    cwd = raw.cwd;
  }
  const server: McpServerConfig = { id };
  if (command !== "") server.command = command;
  if (url !== undefined) server.url = url;
  if (headers !== undefined) server.headers = headers;
  if (args !== undefined) server.args = args;
  if (env !== undefined) server.env = env;
  if (cwd !== undefined) server.cwd = cwd;
  return server;
}

/**
 * Parse the `mcp` section of the config file. `undefined` means "no mcp
 * section" (or nothing usable in it); rejected entries are collected, never
 * thrown — the manager turns them into notices.
 */
export function parseMcpConfig(value: unknown): McpConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    return { servers: [], rejected: ["mcp must be an object with an optional `servers` array"] };
  }
  const raw = value as Record<string, unknown>;
  if (raw.servers === undefined) return undefined;
  if (!Array.isArray(raw.servers)) return { servers: [], rejected: ["mcp.servers must be an array"] };
  const servers: McpServerConfig[] = [];
  const rejected: string[] = [];
  const ids = new Set<string>();
  (raw.servers as unknown[]).forEach((item, index) => {
    const parsed = parseMcpServer(item, index);
    if (typeof parsed === "string") {
      rejected.push(parsed);
      return;
    }
    if (ids.has(parsed.id)) {
      rejected.push(`mcp.servers[${index}] duplicates server id ${JSON.stringify(parsed.id)}; skipped`);
      return;
    }
    ids.add(parsed.id);
    servers.push(parsed);
  });
  if (servers.length === 0 && rejected.length === 0) return undefined;
  return { servers, rejected };
}

/** The slug a language server id must match, matching the MCP grammar. */
const LSP_SERVER_ID = /^[a-z0-9-]+$/;

/**
 * Validate one `lsp.servers[]` entry. Returns the normalized server, or a
 * readable reason string — never throws: a malformed entry is a skip that gets
 * named, not a startup failure. Mirrors parseMcpServer.
 */
export function parseLspServer(value: unknown, index: number): LspServerConfig | string {
  const where = `lsp.servers[${index}]`;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `${where} is not an object`;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id === "" || !LSP_SERVER_ID.test(id)) {
    return `${where}.id must match [a-z0-9-] (got ${JSON.stringify(raw.id ?? null)})`;
  }
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (command === "") return `${where}.command must be a non-empty string`;
  let args: string[] | undefined;
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== "string")) {
      return `${where}.args must be an array of strings`;
    }
    args = raw.args as string[];
  }
  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (raw.env === null || typeof raw.env !== "object" || Array.isArray(raw.env)) {
      return `${where}.env must be an object of strings`;
    }
    for (const [key, item] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof item !== "string") return `${where}.env.${key} must be a string`;
    }
    env = { ...(raw.env as Record<string, string>) };
  }
  if (!Array.isArray(raw.extensions) || raw.extensions.length === 0) {
    return `${where}.extensions must be a non-empty array of strings`;
  }
  const extensions: string[] = [];
  for (const ext of raw.extensions as unknown[]) {
    if (typeof ext !== "string" || ext.trim() === "") {
      return `${where}.extensions must be a non-empty array of strings`;
    }
    // Normalize: dotless, lowercased, so matching is by the bare extension.
    extensions.push(ext.trim().replace(/^\.+/, "").toLowerCase());
  }
  let rootMarkers: string[] | undefined;
  if (raw.rootMarkers !== undefined) {
    if (!Array.isArray(raw.rootMarkers) || raw.rootMarkers.some((m) => typeof m !== "string")) {
      return `${where}.rootMarkers must be an array of strings`;
    }
    rootMarkers = raw.rootMarkers as string[];
  }
  const server: LspServerConfig = { id, command, extensions };
  if (args !== undefined) server.args = args;
  if (env !== undefined) server.env = env;
  if (rootMarkers !== undefined) server.rootMarkers = rootMarkers;
  return server;
}

/**
 * Parse the `lsp` section of the config file. `undefined` means "no lsp
 * section" (or nothing usable in it); rejected entries are collected, never
 * thrown. Default OFF: absent section -> undefined. Mirrors parseMcpConfig.
 */
export function parseLspConfig(value: unknown): LspConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    return { servers: [], rejected: ["lsp must be an object with an optional `servers` array"] };
  }
  const raw = value as Record<string, unknown>;
  if (raw.servers === undefined) return undefined;
  if (!Array.isArray(raw.servers)) return { servers: [], rejected: ["lsp.servers must be an array"] };
  const servers: LspServerConfig[] = [];
  const rejected: string[] = [];
  const ids = new Set<string>();
  (raw.servers as unknown[]).forEach((item, index) => {
    const parsed = parseLspServer(item, index);
    if (typeof parsed === "string") {
      rejected.push(parsed);
      return;
    }
    if (ids.has(parsed.id)) {
      rejected.push(`lsp.servers[${index}] duplicates server id ${JSON.stringify(parsed.id)}; skipped`);
      return;
    }
    ids.add(parsed.id);
    servers.push(parsed);
  });
  if (servers.length === 0 && rejected.length === 0) return undefined;
  return { servers, rejected };
}

/**
 * The configured language servers that handle a file, selected by its dotless,
 * lowercased extension. Pure: returns `[]` for an undefined config or an
 * unconfigured extension.
 */
export function lspServersForFile(config: LspConfig | undefined, absPath: string): LspServerConfig[] {
  if (config === undefined) return [];
  const dot = absPath.lastIndexOf(".");
  const slash = Math.max(absPath.lastIndexOf("/"), absPath.lastIndexOf("\\"));
  if (dot <= slash + 1) return []; // no extension, or a dotfile with no extension
  const ext = absPath.slice(dot + 1).toLowerCase();
  if (ext === "") return [];
  return config.servers.filter((server) => server.extensions.includes(ext));
}

/** A registered provider id must be a slug, the same grammar MCP ids use. */
const PROVIDER_ID = /^[a-z0-9-]+$/;

/**
 * Validate one `providers[]` entry. Returns the normalized entry, or a readable
 * reason string — never throws: a malformed entry is a named skip (mirrors
 * parseMcpServer), not a startup failure. The protocol defaults to
 * `openai-chat`, the only value in v1; any other value is rejected readably.
 */
export function parseProviderEntry(value: unknown, index: number): ProviderRegistryEntry | string {
  const where = `providers[${index}]`;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `${where} is not an object`;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id === "" || !PROVIDER_ID.test(id)) {
    return `${where}.id must match [a-z0-9-] (got ${JSON.stringify(raw.id ?? null)})`;
  }
  if ((PROVIDER_NAMES as readonly string[]).includes(id)) {
    return `${where}.id ${JSON.stringify(id)} collides with a built-in provider; choose another id`;
  }
  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
  if (baseUrl === "") return `${where}.baseUrl must be a non-empty string`;
  if (!/^https?:\/\//i.test(baseUrl)) return `${where}.baseUrl must be an http(s) URL (got ${JSON.stringify(baseUrl)})`;
  let protocol: ProviderProtocol = "openai-chat";
  if (raw.protocol !== undefined) {
    if (raw.protocol !== "openai-chat") {
      return `${where}.protocol must be "openai-chat" in v1 (got ${JSON.stringify(raw.protocol)})`;
    }
    protocol = raw.protocol;
  }
  let envKey: string | undefined;
  if (raw.envKey !== undefined) {
    if (typeof raw.envKey !== "string" || raw.envKey.trim() === "") return `${where}.envKey must be a non-empty string`;
    envKey = raw.envKey.trim();
  }
  let apiKey: string | undefined;
  if (raw.apiKey !== undefined) {
    if (typeof raw.apiKey !== "string" || raw.apiKey.trim() === "") return `${where}.apiKey must be a non-empty string`;
    apiKey = raw.apiKey.trim();
  }
  let models: string[] | undefined;
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models) || raw.models.some((m) => typeof m !== "string" || m.trim() === "")) {
      return `${where}.models must be an array of non-empty strings`;
    }
    models = (raw.models as string[]).map((m) => m.trim());
  }
  let toolFormat: ToolFormat | undefined;
  if (raw.toolFormat !== undefined) {
    const allowedFormats = new Set([
      "xml",
      "hermes",
      "qwen3",
      "harmony",
      "kimi",
      "glm",
      "deepseek",
      "gemini",
      "gemma",
      "minimax",
      "anthropic",
    ]);
    if (typeof raw.toolFormat !== "string" || !allowedFormats.has(raw.toolFormat)) {
      return `${where}.toolFormat must be one of xml|hermes|qwen3|harmony|kimi|glm|deepseek|gemini|gemma|minimax|anthropic (got ${JSON.stringify(raw.toolFormat)})`;
    }
    toolFormat = raw.toolFormat as ToolFormat;
  }
  let toolIdMaxLength: number | undefined;
  if (raw.toolIdMaxLength !== undefined) {
    if (!Number.isInteger(raw.toolIdMaxLength) || (raw.toolIdMaxLength as number) < 4 || (raw.toolIdMaxLength as number) > 128) {
      return `${where}.toolIdMaxLength must be an integer between 4 and 128`;
    }
    toolIdMaxLength = raw.toolIdMaxLength as number;
  }
  let toolIdPrefix: string | undefined;
  if (raw.toolIdPrefix !== undefined) {
    if (typeof raw.toolIdPrefix !== "string" || !/^[A-Za-z0-9_-]*$/.test(raw.toolIdPrefix)) {
      return `${where}.toolIdPrefix must match [A-Za-z0-9_-]*`;
    }
    toolIdPrefix = raw.toolIdPrefix;
  }
  const entry: ProviderRegistryEntry = { id, baseUrl, protocol };
  if (envKey !== undefined) entry.envKey = envKey;
  if (apiKey !== undefined) entry.apiKey = apiKey;
  if (models !== undefined) entry.models = models;
  if (toolFormat !== undefined) entry.toolFormat = toolFormat;
  if (toolIdMaxLength !== undefined) entry.toolIdMaxLength = toolIdMaxLength;
  if (toolIdPrefix !== undefined) entry.toolIdPrefix = toolIdPrefix;
  const oauth = parseProviderOAuth(raw.oauth, where);
  if (typeof oauth === "string") return oauth;
  if (oauth !== undefined) entry.oauth = oauth;
  return entry;
}

function parseProviderOAuth(value: unknown, where: string): ProviderOAuthEndpoints | undefined | string {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `${where}.oauth must be an object`;
  const raw = value as Record<string, unknown>;
  const authorizeUrl = typeof raw.authorizeUrl === "string" ? raw.authorizeUrl.trim() : "";
  const tokenUrl = typeof raw.tokenUrl === "string" ? raw.tokenUrl.trim() : "";
  const clientId = typeof raw.clientId === "string" ? raw.clientId.trim() : "";
  if (authorizeUrl === "" || tokenUrl === "" || clientId === "") {
    return `${where}.oauth needs authorizeUrl, tokenUrl and clientId`;
  }
  if (!/^https?:\/\//i.test(authorizeUrl) || !/^https?:\/\//i.test(tokenUrl)) {
    return `${where}.oauth URLs must be http(s)`;
  }
  const out: ProviderOAuthEndpoints = { authorizeUrl, tokenUrl, clientId };
  if (Array.isArray(raw.scopes)) {
    out.scopes = raw.scopes.map((s) => String(s).trim()).filter((s) => s !== "");
  }
  if (typeof raw.callbackPath === "string" && raw.callbackPath.trim() !== "") {
    out.callbackPath = raw.callbackPath.trim();
  }
  if (typeof raw.clientSecret === "string" && raw.clientSecret.trim() !== "") {
    out.clientSecret = raw.clientSecret.trim();
  }
  if (typeof raw.deviceAuthorizationUrl === "string" && raw.deviceAuthorizationUrl.trim() !== "") {
    const deviceUrl = raw.deviceAuthorizationUrl.trim();
    if (!/^https?:\/\//i.test(deviceUrl)) return `${where}.oauth deviceAuthorizationUrl must be http(s)`;
    out.deviceAuthorizationUrl = deviceUrl;
  }
  return out;
}

/**
 * Parse the `providers` section of the config file. `undefined` means "no
 * providers section" (or nothing usable in it); rejected entries are collected,
 * never thrown — the banner turns them into notices, the same way the MCP
 * section does.
 */
export function parseProviderRegistry(value: unknown): ProviderRegistry | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return { providers: [], rejected: ["providers must be an array"] };
  const providers: ProviderRegistryEntry[] = [];
  const rejected: string[] = [];
  const ids = new Set<string>();
  value.forEach((item, index) => {
    const parsed = parseProviderEntry(item, index);
    if (typeof parsed === "string") {
      rejected.push(parsed);
      return;
    }
    if (ids.has(parsed.id)) {
      rejected.push(`providers[${index}] duplicates provider id ${JSON.stringify(parsed.id)}; skipped`);
      return;
    }
    ids.add(parsed.id);
    providers.push(parsed);
  });
  if (providers.length === 0 && rejected.length === 0) return undefined;
  return { providers, rejected };
}

/**
 * Resolve a registered entry's credential against the environment. Precedence:
 * an explicit `apiKey` → the entry's `envKey` env var → `HZ_API_KEY` → none.
 * `wantsKey` records whether the entry declared any key source at all: an entry
 * with no apiKey and no envKey (and no HZ_API_KEY) is treated as keyless (a
 * local vLLM), while an entry that wanted a key but could not find one resolves
 * to `{ kind: "none" }` with `wantsKey: true` so makeProvider can explain it.
 */
export function resolveRegistryCredential(entry: ProviderRegistryEntry, env: EnvLike): { credential: Credential; wantsKey: boolean } {
  const wantsKey = entry.apiKey !== undefined || entry.envKey !== undefined;
  const fromApiKey = str(entry.apiKey);
  const fromEnvKey = entry.envKey ? str(env[entry.envKey]) : undefined;
  const fromHz = str(env.HZ_API_KEY);
  const value = fromApiKey ?? fromEnvKey ?? fromHz;
  if (value !== undefined) return { credential: { kind: "apiKey", value }, wantsKey: true };
  const home = typeof env.HOME === "string" && env.HOME !== "" ? env.HOME : homedir();
  const fromOAuth = credentialFromStore(entry.id, home);
  if (fromOAuth !== undefined) return { credential: fromOAuth, wantsKey: true };
  return { credential: { kind: "none" }, wantsKey };
}

/**
 * Read the config file. Anything unreadable, malformed or of the wrong shape is
 * treated as absent: a broken config file must never stop the chat from starting.
 */
/** Parsed workspace `config.json` (missing / bad → `{}`). */
export function readWorkspaceConfigFile(workspace: string): ConfigFile {
  const file = workspaceConfigFile(workspace);
  return readConfigFile(file);
}

/**
 * Merge user then workspace config files. `CONFIG_UNSET` drops the workspace
 * override so the user value wins.
 */
export function mergeConfigFileLayers(user: ConfigFile, workspace: ConfigFile): ConfigFile {
  const out: ConfigFile = { ...user };
  for (const [key, raw] of Object.entries(workspace)) {
    if (!WORKSPACE_CONFIG_LAYER_KEYS.has(key)) continue;
    if (isConfigUnset(raw)) {
      continue;
    }
    (out as Record<string, unknown>)[key] = raw;
  }
  return out;
}

export function readConfigFile(file: string = defaultConfigPath()): ConfigFile {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as ConfigFile;
    }
    return {};
  } catch {
    return {};
  }
}

/** A provider key sitting in the environment is a hint, not an order. */
function detectProvider(env: EnvLike): ProviderName | undefined {
  if (str(env.ANTHROPIC_API_KEY)) return "anthropic";
  const openAiKey = str(env.OPENAI_API_KEY);
  const isGroqKey = openAiKey?.startsWith("gsk_") && !str(env.OPENAI_BASE_URL) && !str(env.HZ_BASE_URL);
  if (openAiKey && !isGroqKey) return "openai";
  if (str(env.GEMINI_API_KEY) || str(env.GOOGLE_API_KEY)) return "google";
  if (str(env.NVIDIA_API_KEY)) return "nvidia";
  // A lone `gsk_` (Groq) key with no base URL must NOT select OpenAI: that
  // would disclose the Groq credential to api.openai.com (ruling **1269**).
  // With OPENAI_BASE_URL/HZ_BASE_URL set it routes via the openai branch above.
  return undefined;
}

/** Providers that have valid/usable credentials configured in the environment. */
export function detectAvailableProviders(env: EnvLike): ProviderName[] {
  const list: ProviderName[] = [];
  if (str(env.ANTHROPIC_API_KEY)) list.push("anthropic");
  const openAiKey = str(env.OPENAI_API_KEY);
  if (openAiKey && (!openAiKey.startsWith("gsk_") || str(env.OPENAI_BASE_URL) || str(env.HZ_BASE_URL))) {
    list.push("openai");
  }
  if (str(env.GEMINI_API_KEY) || str(env.GOOGLE_API_KEY)) list.push("google");
  if (str(env.NVIDIA_API_KEY)) list.push("nvidia");
  return list;
}

function providerKey(provider: ProviderName, env: EnvLike): string | undefined {
  if (provider === "anthropic") return str(env.ANTHROPIC_API_KEY);
  if (provider === "openai") return str(env.OPENAI_API_KEY);
  if (provider === "google") return str(env.GEMINI_API_KEY) ?? str(env.GOOGLE_API_KEY);
  if (provider === "nvidia") return str(env.NVIDIA_API_KEY);
  if (provider === "azure") return str(env.AZURE_OPENAI_API_KEY) ?? str(env.AZURE_API_KEY);
  // Bedrock credentials are a key PAIR read by the adapter from env directly;
  // the access key id alone serves as the presence signal for missingKey().
  if (provider === "bedrock") return str(env.AWS_ACCESS_KEY_ID);
  return undefined;
}

const LOCAL_KEYLESS_PROVIDER_PRESETS: Readonly<
  Record<string, CatalogProvider & { protocol: ProviderProtocol; baseUrl: string }>
> = {
  vllm: {
    id: "vllm",
    name: "vLLM",
    protocol: "openai-chat",
    baseUrl: "http://127.0.0.1:8000/v1",
    env: ["VLLM_API_KEY"],
    defaultModel: "default",
    models: {},
  },
  lmstudio: {
    id: "lmstudio",
    name: "LM Studio",
    protocol: "openai-chat",
    baseUrl: "http://127.0.0.1:1234/v1",
    env: ["LMSTUDIO_API_KEY"],
    defaultModel: "default",
    models: {},
  },
};

function isLocalhostUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/i.test(url.trim());
}

function isLocalKeylessProvider(
  providerId: string,
  baseUrl: string | undefined,
  protocol: ProviderProtocol | undefined,
): boolean {
  const id = providerId.trim().toLowerCase();
  return protocol === "ollama" || id === "ollama" || id === "lmstudio" || id === "vllm" || isLocalhostUrl(baseUrl);
}

/**
 * Expand `${VAR}` templates in models.dev v2 provider base URLs (e.g. Azure
 * `${AZURE_RESOURCE_NAME}`, Cloudflare `${CLOUDFLARE_ACCOUNT_ID}`/`${CLOUDFLARE_GATEWAY_ID}`,
 * Vertex `${GOOGLE_VERTEX_PROJECT}`/`${GOOGLE_VERTEX_LOCATION}`, Bedrock `${AWS_REGION}`).
 */
export function expandBaseUrlTemplate(template: string, env: EnvLike): string {
  if (!template.includes("${")) return template;
  return template.replace(/\$\{([A-Za-z0-9_]+)\}/g, (match, varName: string) => {
    const direct = str(env[varName]);
    if (direct !== undefined) return direct;
    if (varName === "AWS_REGION") {
      return str(env.AWS_DEFAULT_REGION) ?? "us-east-1";
    }
    if (varName === "GOOGLE_VERTEX_ENDPOINT") {
      const loc = str(env.GOOGLE_VERTEX_LOCATION);
      if (loc && loc !== "global") return `${loc}-aiplatform.googleapis.com`;
      return "aiplatform.googleapis.com";
    }
    return match;
  });
}

function resolveCatalogProviderCredential(
  provider: CatalogProvider & { protocol: ProviderProtocol; baseUrl: string },
  env: EnvLike,
  fileApiKey: string | undefined,
  home: string,
): { credential: Credential; wantsKey: boolean; apiKeySource?: HzConfig["sources"]["apiKey"] } {
  // Provider-specific sources beat the generic HZ_API_KEY (ruling **1269**):
  // file apiKey → provider env names → HZ_API_KEY → credential store.
  if (fileApiKey !== undefined) {
    return { credential: { kind: "apiKey", value: fileApiKey }, wantsKey: true, apiKeySource: "file" };
  }
  for (const envName of provider.env ?? []) {
    const val = str(env[envName]);
    if (val !== undefined) return { credential: { kind: "apiKey", value: val }, wantsKey: true, apiKeySource: "env" };
  }
  const fromHz = str(env.HZ_API_KEY);
  if (fromHz !== undefined) return { credential: { kind: "apiKey", value: fromHz }, wantsKey: true, apiKeySource: "env" };
  const fromStore = credentialFromStore(provider.id, home);
  if (fromStore !== undefined) {
    return {
      credential: fromStore,
      wantsKey: true,
      apiKeySource: fromStore.kind === "apiKey" ? "file" : undefined,
    };
  }
  const keyless = isLocalKeylessProvider(provider.id, provider.baseUrl, provider.protocol);
  const wantsKey = !keyless && (provider.env?.length ?? 0) > 0;
  return { credential: { kind: "none" }, wantsKey };
}

function catalogProviderIfSupported(
  catalog: LoadedCatalog,
  id: string | undefined,
  overrideBaseUrl: string | undefined,
  env: EnvLike,
): (CatalogProvider & { protocol: ProviderProtocol; baseUrl: string }) | undefined {
  if (id === undefined) return undefined;
  const key = id.trim().toLowerCase();
  const candidate = catalog.providers[key] ?? LOCAL_KEYLESS_PROVIDER_PRESETS[key];
  if (!candidate) return undefined;
  const protocol = candidate.protocol;
  if (protocol === undefined || !SUPPORTED_CATALOG_PROTOCOLS.includes(protocol)) return undefined;
  const rawBaseUrl = overrideBaseUrl ?? candidate.baseUrl;
  if (rawBaseUrl === undefined) return undefined;
  const baseUrl = expandBaseUrlTemplate(rawBaseUrl, env);
  if (!/^https?:\/\//i.test(baseUrl)) return undefined;
  return { ...candidate, protocol, baseUrl };
}

/** Resolve the effective configuration (pure; the environment is injectable). */
export function loadConfig(
  env: EnvLike = process.env,
  file: string = defaultConfigPath(),
  workspace?: string,
): HzConfig {
  const fromFile = mergeConfigFileLayers(
    readConfigFile(file),
    workspace !== undefined && workspace.trim() !== "" ? readWorkspaceConfigFile(workspace) : {},
  );
  const registry = parseProviderRegistry(fromFile.providers);
  const catalogHome = str(env.HOME) ?? homeFromConfigPath(file) ?? homedir();
  const catalog = loadCatalog(env, catalogHome);

  const envBase = str(env.HZ_BASE_URL);
  const fileBase = str(fromFile.baseUrl);
  const fileKey = str(fromFile.apiKey);

  // Built-ins resolve FIRST (a registered id may not collide with one anyway);
  // then user `config.providers[]`; then catalog-backed providers (when present
  // in the loaded catalog with a supported protocol + http(s) baseUrl). Anything
  // else keeps the exact unknown-provider fail-loud path in `makeProvider`.
  const rawEnvProvider = str(env.HZ_PROVIDER);
  const rawFileProvider = str(fromFile.provider);
  const envProvider = normalizeProvider(rawEnvProvider);
  const fileProvider = normalizeProvider(rawFileProvider);
  const detected = detectProvider(env);

  const registered = (id: string | undefined): ProviderRegistryEntry | undefined =>
    id !== undefined ? registry?.providers.find((entry) => entry.id === id.toLowerCase()) : undefined;
  const envRegistered = envProvider ? undefined : registered(rawEnvProvider);
  const fileRegistered = envProvider || envRegistered ? undefined : registered(rawFileProvider);
  const selectedEntry = envRegistered ?? fileRegistered;

  const envCatalogProvider =
    envProvider || envRegistered ? undefined : catalogProviderIfSupported(catalog, rawEnvProvider, envBase ?? fileBase, env);
  const fileCatalogProvider =
    envProvider || envRegistered || envCatalogProvider || fileProvider || fileRegistered
      ? undefined
      : catalogProviderIfSupported(catalog, rawFileProvider, envBase ?? fileBase, env);
  const selectedCatalogProvider = envCatalogProvider ?? fileCatalogProvider;

  const unknownEnvId =
    rawEnvProvider && !envProvider && !envRegistered && !envCatalogProvider
      ? rawEnvProvider.trim().toLowerCase()
      : undefined;
  const unknownFileId =
    !unknownEnvId && rawFileProvider && !fileProvider && !fileRegistered && !fileCatalogProvider
      ? rawFileProvider.trim().toLowerCase()
      : undefined;

  const provider: HzConfig["provider"] =
    envProvider ??
    envRegistered?.id ??
    envCatalogProvider?.id ??
    fileProvider ??
    fileRegistered?.id ??
    fileCatalogProvider?.id ??
    unknownEnvId ??
    unknownFileId ??
    detected ??
    "openai";
  const providerSource: HzConfig["sources"]["provider"] =
    envProvider || envRegistered || envCatalogProvider || unknownEnvId === "google-vertex"
      ? "env"
      : fileProvider || fileRegistered || fileCatalogProvider || unknownFileId === "google-vertex"
        ? "file"
        : detected
          ? "detected"
          : "default";

  // A registered or catalog-backed provider carries its own endpoint, protocol,
  // and credential; `makeProvider` dispatches on `resolved.protocol`.
  let resolved: ResolvedProvider | undefined;
  let catalogApiKeySource: HzConfig["sources"]["apiKey"] | undefined;
  if (selectedEntry) {
    const { credential, wantsKey } = resolveRegistryCredential(selectedEntry, env);
    resolved = {
      name: selectedEntry.id,
      baseUrl: selectedEntry.baseUrl,
      protocol: selectedEntry.protocol,
      credential,
      wantsKey,
      toolFormat: selectedEntry.toolFormat,
      oauth: selectedEntry.oauth,
      toolIdMaxLength: selectedEntry.toolIdMaxLength,
      toolIdPrefix: selectedEntry.toolIdPrefix,
    };
  } else if (selectedCatalogProvider) {
    const { credential, wantsKey, apiKeySource } = resolveCatalogProviderCredential(
      selectedCatalogProvider,
      env,
      fileKey,
      catalogHome,
    );
    catalogApiKeySource = apiKeySource;
    resolved = {
      name: selectedCatalogProvider.id,
      baseUrl: selectedCatalogProvider.baseUrl,
      protocol: selectedCatalogProvider.protocol,
      credential,
      wantsKey,
      ...(selectedCatalogProvider.env && selectedCatalogProvider.env.length > 0
        ? { envKeys: selectedCatalogProvider.env }
        : {}),
    };
  }

  const envToolFormat = str(env.HZ_TOOL_FORMAT);
  let toolFormat: ToolFormat | undefined;
  const envFormats = new Set([
    "xml",
    "hermes",
    "qwen3",
    "harmony",
    "kimi",
    "glm",
    "deepseek",
    "gemini",
    "gemma",
    "minimax",
    "anthropic",
  ]);
  if (envFormats.has(envToolFormat)) toolFormat = envToolFormat as ToolFormat;
  else if (resolved?.toolFormat !== undefined) toolFormat = resolved.toolFormat;

  const envModel = str(env.HZ_MODEL);
  const fileModel = str(fromFile.model);
  const registryModel = selectedEntry?.models?.[0];
  const catalogModelDefault = selectedCatalogProvider?.defaultModel;
  const builtinModel =
    selectedEntry || selectedCatalogProvider
      ? ""
      : provider === "google-vertex"
        ? "gemini-2.5-flash"
        : builtinDefaultModel(provider as ProviderName, catalog);
  const model =
    envModel ??
    fileModel ??
    registryModel ??
    catalogModelDefault ??
    builtinModel ??
    builtinDefaultModel(
      provider in DEFAULT_MODELS ? (provider as ProviderName) : "openai",
      catalog,
    );

  if (selectedCatalogProvider && resolved && model !== "") {
    const modelRecord = selectedCatalogProvider.models[model];
    if (modelRecord) {
      if (modelRecord.protocol && SUPPORTED_CATALOG_PROTOCOLS.includes(modelRecord.protocol)) {
        resolved = { ...resolved, protocol: modelRecord.protocol };
      }
      if (!envBase && !fileBase && modelRecord.baseUrl) {
        const expanded = expandBaseUrlTemplate(modelRecord.baseUrl, env);
        if (/^https?:\/\//i.test(expanded)) {
          resolved = { ...resolved, baseUrl: expanded };
        }
      }
      if (modelRecord.headers && Object.keys(modelRecord.headers).length > 0) {
        resolved = { ...resolved, headers: { ...modelRecord.headers } };
      }
    }
  }

  if (toolFormat === undefined && model !== "") {
    toolFormat = toolFormatForCatalogModel(catalog, selectedEntry?.id ?? selectedCatalogProvider?.id ?? provider, model);
  }

  const defaultBase = selectedEntry
    ? selectedEntry.baseUrl
    : selectedCatalogProvider
      ? (resolved?.baseUrl ?? selectedCatalogProvider.baseUrl)
      : provider === "mock"
        ? undefined
        : DEFAULT_BASE_URLS[provider as Exclude<ProviderName, "mock">];
  // OPENAI_BASE_URL is honored for the openai provider only (ruling **1269**):
  // Groq and other OpenAI-compatible endpoints are routinely pointed to this way.
  const openAiBase = provider === "openai" ? str(env.OPENAI_BASE_URL) : undefined;
  // Azure resource-name expansion (models.dev parity, ruling **1290**): the
  // builtin azure adapter keeps the catalog's AZURE_RESOURCE_NAME endpoint rule.
  const azureResourceBase =
    provider === "azure"
      ? str(env.AZURE_RESOURCE_NAME) !== undefined
        ? `https://${str(env.AZURE_RESOURCE_NAME)}.openai.azure.com`
        : undefined
      : undefined;
  const bedrockMantle = str(env.HZ_BEDROCK_MANTLE)?.toLowerCase();
  const bedrockUseMantle = bedrockMantle === "1" || bedrockMantle === "true" || bedrockMantle === "yes";
  const bedrockRegion = str(env.AWS_REGION) ?? str(env.AWS_DEFAULT_REGION) ?? "us-east-1";
  const bedrockRegionBase =
    provider === "bedrock"
      ? bedrockUseMantle
        ? `https://bedrock-mantle.${bedrockRegion}.api.aws`
        : `https://bedrock-runtime.${bedrockRegion}.amazonaws.com`
      : undefined;
  const vertexLocation = (str(env.GOOGLE_VERTEX_LOCATION) ?? str(env.CLOUD_ML_REGION) ?? "us-central1").toLowerCase();
  const vertexBase =
    provider === "google-vertex"
      ? vertexLocation === "global"
        ? "https://aiplatform.googleapis.com"
        : `https://${vertexLocation}-aiplatform.googleapis.com`
      : undefined;
  const baseUrl = envBase ?? openAiBase ?? fileBase ?? azureResourceBase ?? bedrockRegionBase ?? vertexBase ?? defaultBase;

  const envKey = str(env.HZ_API_KEY);
  const detectedKey = selectedEntry || selectedCatalogProvider
    ? undefined
    : provider === "google-vertex"
      ? (str(env.GOOGLE_VERTEX_ACCESS_TOKEN) ?? str(env.GOOGLE_APPLICATION_CREDENTIALS))
      : providerKey(provider as ProviderName, env);
  const registryKey = resolved?.credential.kind === "apiKey" ? resolved.credential.value : undefined;
  // Provider-specific env key beats the generic HZ_API_KEY (ruling **1269**):
  // a multi-provider host must never cross-send one vendor's key to another.
  const apiKey = detectedKey ?? envKey ?? fileKey ?? registryKey;

  // NF-073: HZ_MAX_STEPS / HZ_MAX_TOKENS / HZ_MAX_WALL_MS, 0 = unlimited.
  const budget: RunBudget = {};
  const envSteps = envNumber(str(env.HZ_MAX_STEPS));
  const envTokens = envNumber(str(env.HZ_MAX_TOKENS));
  const envWall = envNumber(str(env.HZ_MAX_WALL_MS));
  if (envSteps !== undefined) budget.maxSteps = envSteps;
  if (envTokens !== undefined) budget.maxTokens = envTokens;
  if (envWall !== undefined) budget.maxWallMs = envWall;

  const fileMode = str(fromFile.permissionMode);
  const fileAutonomy = str(fromFile.autonomy);
  const autonomyParsed = fileAutonomy !== undefined ? parseAutonomyPreset(fileAutonomy) : undefined;
  const autonomyRejected =
    fileAutonomy !== undefined && autonomyParsed === undefined
      ? documentConfigRejection("autonomy", autonomyPresetError(fileAutonomy))
      : undefined;
  const permissionMode =
    fileMode !== undefined
      ? parsePermissionMode(fileMode)
      : autonomyParsed !== undefined
        ? autonomyParsed.permissionMode
        : undefined;
  const permissionModeRejected =
    fileMode !== undefined && permissionMode === undefined
      ? documentConfigRejection("permissionMode", permissionModeError(fileMode))
      : undefined;

  const mcp = parseMcpConfig(fromFile.mcp);
  const lsp = parseLspConfig(fromFile.lsp);
  const lint = parseLintConfig(fromFile.lint);
  const trustedWorkspaceHooks = parseTrustedWorkspaceHooks(fromFile.trustedWorkspaceHooks);
  const theme = parseTheme(fromFile.theme);
  const notify = parseNotify(fromFile.notify);
  const statusLine = parseStatusLine(fromFile.statusLine);
  const classFields = parseConfigClassFields(fromFile as Record<string, unknown>);

  // Where the registry or catalog key came from, for the banner.
  const registryKeySource: HzConfig["sources"]["apiKey"] | undefined = selectedEntry
    ? resolved?.credential.kind === "apiKey"
      ? selectedEntry.apiKey
        ? "file"
        : "env"
      : undefined
    : catalogApiKeySource;

  return {
    provider,
    model,
    baseUrl,
    apiKey,
    budget: Object.keys(budget).length > 0 ? budget : undefined,
    mcp,
    lsp,
    lint,
    permissionMode,
    permissionModeRejected,
    autonomy: autonomyParsed?.id,
    autonomyRejected,
    trustedWorkspaceHooks,
    theme,
    notify,
    statusLine,
    providerClass: classFields.providerClass,
    modelClass: classFields.modelClass,
    formatMessageClass: classFields.formatMessageClass,
    providerClassRejected:
      classFields.providerClassRejected === undefined
        ? undefined
        : documentConfigRejection("providerClass", classFields.providerClassRejected),
    modelClassRejected:
      classFields.modelClassRejected === undefined
        ? undefined
        : documentConfigRejection("modelClass", classFields.modelClassRejected),
    formatMessageClassRejected:
      classFields.formatMessageClassRejected === undefined
        ? undefined
        : documentConfigRejection("formatMessageClass", classFields.formatMessageClassRejected),
    providers: registry,
    resolved,
    toolFormat,
    sources: {
      provider: providerSource,
      model: envModel ? "env" : fileModel ? "file" : registryModel ? "file" : "default",
      baseUrl: envBase || openAiBase ? "env" : fileBase ? "file" : "default",
      apiKey: detectedKey ? "env" : envKey ? "env" : fileKey ? "file" : (registryKeySource ?? "none"),
    },
  };
}

/**
 * Workspace config path that MUST NOT set `statusLine` (user-config only).
 * Checked under the workspace state root (`.hz/` or legacy `.hzcode/`).
 */
export function workspaceConfigFile(workspace: string): string {
  return path.join(stateRoot(workspace), "config.json");
}

/**
 * If the workspace ships a `statusLine` key, ignore it and notice — a cloned
 * repo must not pick a program that runs on every TUI redraw (docs/33 §5.13).
 */
export function noticeIgnoredWorkspaceStatusLine(
  workspace: string,
  onNotice: (message: string) => void,
): void {
  const file = workspaceConfigFile(workspace);
  if (!existsSync(file)) return;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && "statusLine" in raw) {
      onNotice(
        `workspace statusLine ignored (user-config only): remove statusLine from ${file}`,
      );
    }
  } catch {
    /* unreadable / invalid JSON — not our concern here */
  }
}

/** Parse trusted workspace `mcp.json` under the workspace state root. */
export function readWorkspaceMcpConfig(workspace: string): McpConfig | undefined {
  const file = workspaceMcpConfigFile(workspace);
  if (!existsSync(file)) return undefined;
  try {
    return parseMcpConfig(JSON.parse(readFileSync(file, "utf8")) as unknown);
  } catch {
    return { servers: [], rejected: ["workspace mcp.json is unreadable or invalid JSON"] };
  }
}

/** Parse trusted workspace `providers.json` (array or `{ providers: [] }`). */
export function readWorkspaceProvidersConfig(workspace: string): ProviderRegistry | undefined {
  const file = workspaceProvidersConfigFile(workspace);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "providers" in parsed) {
      return parseProviderRegistry((parsed as { providers: unknown }).providers);
    }
    return parseProviderRegistry(parsed);
  } catch {
    return { providers: [], rejected: ["workspace providers.json is unreadable or invalid JSON"] };
  }
}

/** User servers first; workspace servers append; duplicate ids are rejected. */
export function mergeMcpConfigs(user: McpConfig | undefined, workspace: McpConfig | undefined): McpConfig | undefined {
  if (user === undefined && workspace === undefined) return undefined;
  const servers = [...(user?.servers ?? [])];
  const rejected = [...(user?.rejected ?? []), ...(workspace?.rejected ?? [])];
  const ids = new Set(servers.map((s) => s.id));
  for (const server of workspace?.servers ?? []) {
    if (ids.has(server.id)) {
      rejected.push(`workspace mcp server id ${JSON.stringify(server.id)} duplicates user config; skipped`);
      continue;
    }
    servers.push(server);
    ids.add(server.id);
  }
  if (servers.length === 0 && rejected.length === 0) return undefined;
  return { servers, rejected };
}

/** User providers first; workspace providers append; duplicate ids are rejected. */
export function mergeProviderRegistries(
  user: ProviderRegistry | undefined,
  workspace: ProviderRegistry | undefined,
): ProviderRegistry | undefined {
  if (user === undefined && workspace === undefined) return undefined;
  const providers = [...(user?.providers ?? [])];
  const rejected = [...(user?.rejected ?? []), ...(workspace?.rejected ?? [])];
  const ids = new Set(providers.map((p) => p.id));
  for (const entry of workspace?.providers ?? []) {
    if (ids.has(entry.id)) {
      rejected.push(`workspace provider id ${JSON.stringify(entry.id)} duplicates user config; skipped`);
      continue;
    }
    providers.push(entry);
    ids.add(entry.id);
  }
  if (providers.length === 0 && rejected.length === 0) return undefined;
  return { providers, rejected };
}

/**
 * Merge trusted workspace `mcp.json` and `providers.json` into a user config.
 * Untrusted or digest-mismatched workspace files are ignored and may emit notices.
 */
export function augmentConfigWithTrustedWorkspace(
  config: HzConfig,
  workspace: string,
  env: EnvLike = process.env,
  home: string = homedir(),
  onNotice?: (message: string) => void,
): HzConfig {
  const notice = onNotice ?? (() => undefined);
  const trusted = config.trustedWorkspaceHooks;
  noticeUntrustedWorkspaceMcp(workspace, trusted, home, notice);
  noticeUntrustedWorkspaceProviders(workspace, trusted, home, notice);
  noticeIgnoredWorkspaceStatusLine(workspace, notice);

  const wsMcp = readWorkspaceMcpConfig(workspace);
  const wsProviders = readWorkspaceProvidersConfig(workspace);
  let mcp = config.mcp;
  let providers = config.providers;
  if (wsMcp !== undefined && resolveWorkspaceMcpConfigTrust(workspace, trusted, home, notice)) {
    mcp = mergeMcpConfigs(config.mcp, wsMcp);
  }
  if (wsProviders !== undefined && resolveWorkspaceProvidersConfigTrust(workspace, trusted, home, notice)) {
    providers = mergeProviderRegistries(config.providers, wsProviders);
  }
  if (mcp === config.mcp && providers === config.providers) return config;

  let resolved = config.resolved;
  const providerId = config.provider.toLowerCase();
  const entry = providers?.providers.find((p) => p.id === providerId);
  if (entry !== undefined) {
    const { credential, wantsKey } = resolveRegistryCredential(entry, env);
    resolved = {
      name: entry.id,
      baseUrl: entry.baseUrl,
      protocol: entry.protocol,
      credential,
      wantsKey,
      toolFormat: entry.toolFormat,
      toolIdMaxLength: entry.toolIdMaxLength,
      toolIdPrefix: entry.toolIdPrefix,
      oauth: entry.oauth,
    };
  }
  return { ...config, mcp, providers, resolved };
}

/** One short line for the UI: `mock · mock-1` or `anthropic · claude-sonnet-4-5`. */
export function describeConfig(config: HzConfig): string {
  return `${config.provider} \u00b7 ${config.model}`;
}

/** True when the provider needs a key and does not have one yet. */
export function missingKey(config: HzConfig): string | null {
  // A registered provider: it is missing a key only if it declared one it could
  // not find. A keyless entry (no apiKey/envKey) runs without a key.
  if (config.resolved) {
    if (config.resolved.credential.kind !== "none") return null;
    return config.resolved.wantsKey ? (config.resolved.envKeys?.[0] ?? "HZ_API_KEY") : null;
  }
  if (config.provider === "mock" || config.provider === "ollama") return null;
  if (config.apiKey) return null;
  return config.provider === "anthropic"
    ? "ANTHROPIC_API_KEY"
    : config.provider === "openai"
      ? "OPENAI_API_KEY"
      : config.provider === "nvidia"
        ? "NVIDIA_API_KEY"
        : "GEMINI_API_KEY";
}

/* ----------------------------- config check ----------------------------- */

/**
 * I-7: every config diagnostic carries three things — the FIX, a DOC LINK and
 * an ESCAPE HATCH — in the same text, whatever key it is about. A human reading
 * a `config check` line or a `doctor` hint never has to go hunting through the
 * docs to find out what to do next.
 */
export const CONFIG_ERROR_DOC = "docs/33-handoff.md#configuration-keys / `hzcode config check`";
const CONFIG_ERROR_HOWTO =
  "escape hatch: remove the key so the default applies (or set the matching HZ_* environment variable); verify with `hzcode config check`";

/** The uniform fix + doc link + escape-hatch suffix for one config key. */
export function configErrorGuidance(key: string, fix: string): string {
  return `fix: ${fix}; doc: ${CONFIG_ERROR_DOC}; ${CONFIG_ERROR_HOWTO.replace("the key", () => `"${key}"`)}`;
}

/** Best-effort key name for a validator's reason string (for the guidance). */
function configKeyFromReason(reason: string): string {
  const rules: readonly [RegExp, string][] = [
    [/permission mode|permissionMode/i, "permissionMode"],
    [/autonomy preset|autonomy/i, "autonomy"],
    [/^provider(\b|\.|\[|$)/i, "provider"],
    [/^providers(\b|\.|\[|$)/i, "providers"],
    [/^mcp(\b|\.|$)/i, "mcp"],
    [/^lsp(\b|\.|$)/i, "lsp"],
    [/^lint(\b|\.|$)/i, "lint"],
    [/^(the file|the top level)/i, "config file"],
  ];
  for (const [pattern, key] of rules) if (pattern.test(reason)) return key;
  return "the offending key";
}

/** A complete, self-documenting diagnostic line for an unknown key. */
export function unknownConfigKeyLine(key: string): string {
  const safe = maskSecrets(key);
  return `unknown key (ignored): ${safe} — ${configErrorGuidance(safe, `remove or correctly spell "${safe}"`)}`;
}

/** A complete, self-documenting diagnostic line for a rejected value. */
export function rejectedConfigValueLine(reason: string): string {
  const key = configKeyFromReason(reason);
  return `rejected: ${maskSecrets(reason)} — ${configErrorGuidance(key, `set a valid value for "${key}"`)}`;
}

/** Wrap a raw validator rejection with the same fix/doc/escape-hatch shape. */
export function documentConfigRejection(key: string, reason: string): string {
  return `${reason} — ${configErrorGuidance(key, `set a valid value for "${key}"`)}`;
}

export interface ConfigCheck {
  file: string;
  exists: boolean;
  /** Keys the config does not know; they are ignored. */
  unknown: string[];
  /** Entries or values a validator refused; they are skipped. */
  rejected: string[];
}

/** Machine-readable config surface for `hzcode config check` and `hzcode.schema.json`. */
export const CONFIG_KEYS: Record<string, { type: string; description: string; enum?: readonly string[] }> = {
  provider: { type: "string", description: "Built-in provider id or a registered provider id." },
  model: { type: "string", description: "Model id for the active provider." },
  baseUrl: { type: "string", description: "Override the provider API base URL." },
  apiKey: { type: "string", description: "Inline API key (prefer env vars)." },
  mcp: { type: "object", description: "MCP stdio servers (user config only)." },
  lsp: { type: "object", description: "Language servers to start (user config only)." },
  lint: { type: "object", description: "Workspace lint command config (user config only)." },
  providers: { type: "array", description: "Registered OpenAI-compatible providers." },
  permissionMode: {
    type: "string",
    description: "Starting permission mode.",
    enum: ["default", "plan", "accept-edits", "full-auto", "read-only", "bypass-permissions"],
  },
  autonomy: {
    type: "string",
    description: "Autonomy preset when permissionMode is unset (maps to permission mode).",
    enum: ["manual", "assisted", "auto-edits", "plan-only"],
  },
  sandboxChildNet: {
    type: "string",
    description: "Wrapped-child network posture (`off` → HZ_SANDBOX_CHILD_NET=off). Never claims shell-net enforced.",
    enum: ["off"],
  },
  effectHostKernel: {
    type: "string",
    description: "EffectHost kernel spine when env unset at createRuntime (prototype — not full EffectHost).",
    enum: ["default", "require", "1"],
  },
  trustedWorkspaceHooks: { type: "array", description: "Absolute workspace paths allowed to load workspace hooks.json." },
  theme: { type: "string", description: "Default TUI palette.", enum: ["dark", "light", "auto", "mono"] },
  notify: { type: "object", description: "Turn-end bell prefs (`bell`, `minMs`). User config only." },
  statusLine: { type: "object", description: "User status-line script: command + optional args (JSON on stdin)." },
  providerClass: {
    type: "string",
    description: "H-3 provider class short name or closed import path (no dynamic plugin load).",
    enum: ["openai", "anthropic", "google", "ollama", "mock", "openai-compatible"],
  },
  modelClass: {
    type: "string",
    description: "H-3 model class short name or closed import path.",
    enum: ["openai", "anthropic", "google", "ollama", "mock"],
  },
  formatMessageClass: {
    type: "string",
    description: "H-4 formatter dialect short name (built-in only; no dynamic import).",
    enum: ["openai", "openai-compatible", "anthropic", "google", "ollama", "mock"],
  },
};

const TOP_KEYS = Object.keys(CONFIG_KEYS);
/**
 * I-7: `$schema` is editor metadata (it points at `hzcode.schema.json`), not a
 * runtime key. It is accepted at the top level so editors can attach the schema,
 * but its VALUE is validated: a non-empty string URL or file path with no
 * whitespace/control characters. Every other unknown key is still rejected.
 */
const CONFIG_METADATA_KEYS = new Set(["$schema"]);
/** Snake_case aliases accepted at load (rulings 543 and 545); camelCase is schema/docs form. */
const CONFIG_CLASS_SNAKE_ALIASES = new Set([
  "provider_class",
  "model_class",
  "format_message_class",
]);

function isValidSchemaRef(value: string): boolean {
  const s = value.trim();
  if (s === "" || /\s|[\u0000-\u001f\u007f]/.test(s)) return false;
  return /^https?:\/\//i.test(s) || s.includes("/") || s.includes("\\") || s.toLowerCase().endsWith(".json");
}

const ENTRY_KEYS: Record<string, readonly string[]> = {
  "mcp.servers": ["id", "command", "args", "env", "cwd"],
  "lsp.servers": ["id", "command", "args", "env", "extensions", "rootMarkers"],
  providers: [
      "id",
      "baseUrl",
      "protocol",
      "envKey",
      "apiKey",
      "oauth",
      "models",
      "toolFormat",
      "toolIdMaxLength",
      "toolIdPrefix",
    ],
};

function unknownEntryKeys(list: unknown, label: string, out: string[]): void {
  if (!Array.isArray(list)) return;
  const known = ENTRY_KEYS[label];
  list.forEach((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return;
    for (const key of Object.keys(item as Record<string, unknown>)) {
      if (!known.includes(key)) out.push(`${label}[${index}].${key}`);
    }
  });
}

/**
 * Report what a config file silently ignores: unknown keys (top level and
 * inside registry entries) and values the validators reject. Read-only; never
 * prints a secret value.
 */
export function checkConfigFile(file: string = defaultConfigPath()): ConfigCheck {
  const result: ConfigCheck = { file, exists: false, unknown: [], rejected: [] };
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return result;
  }
  result.exists = true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    result.rejected.push("the file is not valid JSON; all of it is ignored");
    return result;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    result.rejected.push("the top level must be a JSON object; all of it is ignored");
    return result;
  }
  const cfg = parsed as Record<string, unknown>;
  for (const key of Object.keys(cfg)) {
    if (
      !TOP_KEYS.includes(key) &&
      !CONFIG_METADATA_KEYS.has(key) &&
      !CONFIG_CLASS_SNAKE_ALIASES.has(key)
    ) {
      result.unknown.push(key);
    }
  }
  if (cfg.$schema !== undefined) {
    if (typeof cfg.$schema !== "string" || !isValidSchemaRef(cfg.$schema)) {
      result.rejected.push(`$schema must be a string URL or file path (got ${JSON.stringify(cfg.$schema)})`);
    }
  }
  for (const key of ["provider", "model", "baseUrl", "apiKey", "permissionMode"]) {
    if (cfg[key] !== undefined && typeof cfg[key] !== "string") result.rejected.push(`${key} must be a string`);
  }
  if (typeof cfg.provider === "string" && cfg.provider.trim() !== "") {
    const id = cfg.provider.trim().toLowerCase();
    const registered = Array.isArray(cfg.providers) && cfg.providers.some((e) => (e as { id?: unknown })?.id === id);
    const catalogKnown = resolveAnyProvider(id) !== undefined;
    if (normalizeProvider(id) === undefined && !registered && !catalogKnown) result.rejected.push(`provider ${JSON.stringify(cfg.provider)} is not a built-in or a registered provider`);
  }
  const mode = str(cfg.permissionMode);
  if (mode !== undefined && parsePermissionMode(mode) === undefined) result.rejected.push(permissionModeError(mode));
  const autonomy = str(cfg.autonomy);
  if (autonomy !== undefined && parseAutonomyPreset(autonomy) === undefined) result.rejected.push(autonomyPresetError(autonomy));
  const mcpServers = (cfg.mcp as { servers?: unknown } | undefined)?.servers;
  const lspServers = (cfg.lsp as { servers?: unknown } | undefined)?.servers;
  unknownEntryKeys(mcpServers, "mcp.servers", result.unknown);
  unknownEntryKeys(lspServers, "lsp.servers", result.unknown);
  unknownEntryKeys(cfg.providers, "providers", result.unknown);
  if (cfg.mcp !== null && typeof cfg.mcp === "object" && !Array.isArray(cfg.mcp)) {
    for (const key of Object.keys(cfg.mcp as object)) if (key !== "servers") result.unknown.push(`mcp.${key}`);
  }
  if (cfg.lsp !== null && typeof cfg.lsp === "object" && !Array.isArray(cfg.lsp)) {
    for (const key of Object.keys(cfg.lsp as object)) if (key !== "servers") result.unknown.push(`lsp.${key}`);
  }
  result.rejected.push(...(parseMcpConfig(cfg.mcp)?.rejected ?? []));
  result.rejected.push(...(parseLspConfig(cfg.lsp)?.rejected ?? []));
  result.rejected.push(...(parseLintConfig(cfg.lint)?.rejected ?? []));
  result.rejected.push(...(parseProviderRegistry(cfg.providers)?.rejected ?? []));
  return result;
}


/** H-7: contracted form of `hzcode config check` diagnostic counts (ruling 595). */
export function configCheckPublication(check: ConfigCheck): string[] {
  const anchor = "none — this config-check invocation";
  const population = "unknown keys and rejected values reported by checkConfigFile";
  const excludes = "none — counts are diagnostic tallies only (file path/text stay in human render)";
  return [
    metricContract({
      metric: "config check unknown keys",
      anchor,
      population,
      excludes,
      value: check.unknown.length,
    }),
    metricContract({
      metric: "config check rejected values",
      anchor,
      population,
      excludes,
      value: check.rejected.length,
    }),
    metricContract({
      metric: "config check file present",
      anchor,
      population,
      excludes,
      value: check.exists ? 1 : 0,
    }),
  ];
}

export function renderConfigCheck(check: ConfigCheck): string {
  if (!check.exists) return `no config file at ${check.file}; defaults and environment apply`;
  const lines = [`config: ${check.file}`];
  // I-7: every diagnostic line is self-documenting (fix + doc link + escape
  // hatch). Rejected values are echoed (a bad baseUrl may embed credentials),
  // so the whole line is masked before it is shown.
  for (const key of check.unknown) lines.push(`  ${unknownConfigKeyLine(key)}`);
  for (const why of check.rejected) lines.push(`  ${rejectedConfigValueLine(why)}`);
  if (check.unknown.length === 0 && check.rejected.length === 0) lines.push("  ok: every key is known and every value was accepted");
  return lines.join("\n");
}
