/**
 * studio-tui.ts — HorizonCode Truecolor Full-Canvas TUI (Wave 33.2)
 *
 * Distinct Cursor-inspired minimalist layout with HorizonCode's teal/emerald
 * trust-spine identity (no HorizonCode block logo, no purple rail):
 *   - Clean top-aligned header (`◆ HorizonCode v0.1.0` + `● kernel trusted` pill + tip)
 *   - Full-width shaded user message bars + real Markdown rendering for assistant
 *     responses (bold, inline code pills, fenced code blocks, clean bullets)
 *   - Rounded full-width composer (`╭─╮` / `→ Ask HorizonCode…` / `╰─╯`) with exact
 *     column alignment and zero right-edge gaps
 *   - 2-line Cursor-style metadata footer (model/effort + workspace/branch on left;
 *     mode pill + shortcut hints on right)
 *   - Floating `/` fuzzy command popup anchored above the composer + centered
 *     `/connect` & `/model` rounded overlay cards with HorizonCode teal highlight
 */

import * as readline from "node:readline";
import type { Runtime } from "../contracts";
import {
  hasStoredOAuthToken,
  openUrlInBrowser,
  resolveProviderConnectMethods,
  type ProviderConnectMethod,
} from "../core/auth/builtin-oauth";
import { runDeviceCodeLogin } from "../core/auth/device";
import { runPkceLogin } from "../core/auth/login";
import { osKeyringStatus } from "../core/auth/os-keyring";
import { deleteOAuthToken, deleteOAuthTokenViaKernel } from "../core/auth/store";
import type { KernelClient } from "../core/kernel-client";
import { isFreeModelsDisabled } from "../core/catalog/catalog";
import { detectAvailableProviders, persistThemeMode, readConfigFile, saveUserEnvVar, type ProviderRegistryEntry } from "../core/config";
import { effectHostKernelMode } from "../core/effect-kernel-mutation-route";
import { applyExternalAgentMigration, discoverExternalAgentItems, type ExternalMigrationItem } from "../core/external-agent-migration";
import { parsePermissionMode } from "../core/permission-mode";
import { BUILTIN_SLASH_REGISTRY } from "../core/slash-registry";
import { getLastCacheSafeParams } from "../core/forked-agent";
import { generateAwaySummary } from "../core/memory/away-summary";
import { fuzzyScore } from "./fuzzy";
import { decideReleaseHighlights, formatReleaseHighlights, RELEASE_HIGHLIGHTS } from "./release-highlights";
import {
  activeStudioThemeId,
  listStudioThemes,
  resolveNamedStudioPalette,
  setActiveStudioTheme,
} from "./themes";
import {
  applyMentionSelection,
  buildTimelineEntries,
  collectMentionItems,
  collectWorkspaceDiff,
  createVimComposerState,
  extractMentionQuery,
  filterMentionItems,
  handleVimComposerKey,
  searchTranscriptMessages,
  type DiffFileEntry,
  type MentionItem,
  type TimelineEntry,
  type VimComposerState,
} from "./tui-powerups";
import { allCatalogProviders, detectConfiguredPresets } from "../core/provider-presets";
import { copyText, formatCopyNotice } from "./clipboard";
import { EscapeWriter } from "./escape-writer";
import {
  applyAgentProfile,
  currentAgentProfile,
  formatAgentProfileList,
  formatConfigSummary,
  parseAgentProfile,
} from "./agent-config-modals";
import { createApprovalUi, installApprovalHandler, type ApprovalUi } from "./approval";
import { installAskUserHandler } from "./ask-user";
import type { KeyAnswer } from "./approval-card";
import type { ApprovalKeyPrompt } from "./approval-key-prompt";
import {
  allPickerModels,
  connectedPickerModels,
  formatModelCapabilityStrip,
  freePickerModels,
  isModelProviderConfigured,
  type CuratedModelOption,
} from "./interactive-model-picker";
import { createLeaderKeybindMachine } from "./leader-keybind";
import { readGitBranch, SPINNER_UNICODE, SYNC_BEGIN, SYNC_END, syncEnabled } from "./live";
import { loadModelPreferences, recordRecentModel, toggleFavoriteModel } from "./model-preferences";
import { type WizardProviderOption } from "./onboarding-wizard";
import { createPromptStash } from "./prompt-stash";
import { createRenderer } from "./render";
import { loadSessionPreferences, sortSessionsWithPins } from "./session-preferences";
import {
  detectColorLevel,
  detectTheme,
  sanitizeText,
  setThemeMode,
  strip,
  themeMode,
  visibleWidth,
  wrapText,
  type ThemeMode,
} from "./style";
import {
  applyReasoningEffort,
  currentReasoningEffort,
  cycleReasoningEffort,
  type ReasoningEffort,
} from "./variant-picker";

/* ----------------------- HorizonCode truecolor palette ----------------------- */

export interface StudioPalette {
  RESET: string;
  BOLD: string;
  BG_CANVAS: string;
  BG_SURFACE: string;
  BG_CODE: string;
  BG_MODAL: string;
  BG_SEL: string;
  FG_SEL: string;
  FG_TEXT: string;
  FG_MUTED: string;
  FG_DIM: string;
  FG_BORDER: string;
  FG_TEAL: string;
  FG_GREEN: string;
  FG_AMBER: string;
  FG_CODE: string;
}

const DARK_PALETTE: StudioPalette = {
  RESET: "\x1b[0m",
  BOLD: "\x1b[1m",
  BG_CANVAS: "\x1b[48;2;11;13;16m",
  BG_SURFACE: "\x1b[48;2;24;27;32m",
  BG_CODE: "\x1b[48;2;20;24;30m",
  BG_MODAL: "\x1b[48;2;22;25;31m",
  BG_SEL: "\x1b[48;2;20;184;166m", // HorizonCode signature teal selection
  FG_SEL: "\x1b[38;2;10;14;16m\x1b[1m",
  FG_TEXT: "\x1b[38;2;232;236;242m",
  FG_MUTED: "\x1b[38;2;134;142;156m",
  FG_DIM: "\x1b[38;2;86;94;108m",
  FG_BORDER: "\x1b[38;2;52;58;70m",
  FG_TEAL: "\x1b[38;2;45;212;191m",
  FG_GREEN: "\x1b[38;2;74;222;128m",
  FG_AMBER: "\x1b[38;2;245;158;11m",
  FG_CODE: "\x1b[38;2;94;234;212m",
};

const LIGHT_PALETTE: StudioPalette = {
  RESET: "\x1b[0m",
  BOLD: "\x1b[1m",
  BG_CANVAS: "\x1b[48;2;248;250;252m",
  BG_SURFACE: "\x1b[48;2;235;240;246m",
  BG_CODE: "\x1b[48;2;226;232;240m",
  BG_MODAL: "\x1b[48;2;241;245;249m",
  BG_SEL: "\x1b[48;2;13;148;136m",
  FG_SEL: "\x1b[38;2;255;255;255m\x1b[1m",
  FG_TEXT: "\x1b[38;2;15;23;42m",
  FG_MUTED: "\x1b[38;2;71;85;105m",
  FG_DIM: "\x1b[38;2;100;116;139m",
  FG_BORDER: "\x1b[38;2;148;163;184m",
  FG_TEAL: "\x1b[38;2;13;148;136m",
  FG_GREEN: "\x1b[38;2;22;163;74m",
  FG_AMBER: "\x1b[38;2;180;83;9m",
  FG_CODE: "\x1b[38;2;15;118;110m",
};

const MONO_PALETTE: StudioPalette = {
  RESET: "\x1b[0m",
  BOLD: "\x1b[1m",
  BG_CANVAS: "",
  BG_SURFACE: "",
  BG_CODE: "",
  BG_MODAL: "",
  BG_SEL: "\x1b[7m",
  FG_SEL: "\x1b[1m",
  FG_TEXT: "",
  FG_MUTED: "\x1b[2m",
  FG_DIM: "\x1b[2m",
  FG_BORDER: "\x1b[2m",
  FG_TEAL: "",
  FG_GREEN: "",
  FG_AMBER: "",
  FG_CODE: "\x1b[1m",
};

const NO_COLOR_PALETTE: StudioPalette = {
  RESET: "",
  BOLD: "",
  BG_CANVAS: "",
  BG_SURFACE: "",
  BG_CODE: "",
  BG_MODAL: "",
  BG_SEL: "",
  FG_SEL: "",
  FG_TEXT: "",
  FG_MUTED: "",
  FG_DIM: "",
  FG_BORDER: "",
  FG_TEAL: "",
  FG_GREEN: "",
  FG_AMBER: "",
  FG_CODE: "",
};

/** Resolve active Studio TUI palette respecting `NO_COLOR`, `TERM=dumb`, `detectColorLevel()`, named JSON themes, and `themeMode()`. */
export function studioPalette(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = true,
): StudioPalette {
  const level = detectColorLevel(env, isTTY);
  if (level === 0) return NO_COLOR_PALETTE;
  const mode = themeMode();
  if (mode === "mono" || level < 3) return MONO_PALETTE;
  const named = resolveNamedStudioPalette(env, isTTY);
  if (named) return named;
  const resolved = mode === "dark" || mode === "light" ? mode : detectTheme(env);
  return resolved === "light" ? LIGHT_PALETTE : DARK_PALETTE;
}

/* ------------------------------ view state ------------------------------ */

export interface StudioMessage {
  readonly role: "user" | "assistant" | "notice";
  text: string;
}

export interface ConnectProviderOption extends WizardProviderOption {
  readonly popular: boolean;
}

export interface StudioPickerItem {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly active?: boolean;
}

export type ModelModalScope = "connected" | "free" | "all";

export interface OAuthPendingState {
  readonly provider: ConnectProviderOption;
  readonly method: ProviderConnectMethod;
  url?: string;
  userCode?: string;
  status: string;
  error?: string;
  abort?: AbortController;
}

export type StudioModal =
  | { kind: "none" }
  | {
      kind: "connect";
      query: string;
      index: number;
      choosingMethodFor?: ConnectProviderOption;
      methodIndex?: number;
      enteringKeyFor?: ConnectProviderOption;
      keyBuf?: string;
      oauthPending?: OAuthPendingState;
    }
  | {
      kind: "model";
      query: string;
      index: number;
      favorites: Set<string>;
      recent: string[];
      showAll?: boolean;
      scope?: ModelModalScope;
    }
  | {
      kind: "picker";
      title: string;
      subtitle?: string;
      query: string;
      index: number;
      items: readonly StudioPickerItem[];
      onPick?: (item: StudioPickerItem) => void;
      onHighlight?: (item: StudioPickerItem) => void;
      onCancel?: () => void;
    }
  | { kind: "diff"; files: readonly DiffFileEntry[]; fileIndex: number; hunkScroll: number }
  | { kind: "timeline"; entries: readonly TimelineEntry[]; index: number }
  | { kind: "find"; query: string; index: number }
  | { kind: "import"; items: readonly ExternalMigrationItem[]; selected: Set<number>; index: number }
  | { kind: "approval"; title: string; lines: string[]; canAlways: boolean }
  | { kind: "question"; title: string; lines: string[]; input: string };

export interface StudioState {
  readonly version: string;
  readonly workspace: string;
  readonly branch?: string;
  kernelMode: string;
  readonly mcpCount: number;
  planMode: boolean;
  permissionMode?: string;
  model: string;
  provider: string;
  effort: ReasoningEffort;
  input: string;
  busy: boolean;
  spinnerTick: number;
  busyLabel: string;
  scrollOffset: number;
  messages: StudioMessage[];
  slashIndex: number;
  mentionIndex?: number;
  mentionItems?: readonly MentionItem[];
  vim?: VimComposerState;
  modal: StudioModal;
  leaderHint?: string;
}

/* ----------------------------- pure helpers ----------------------------- */

function fitPlain(raw: string, width: number): string {
  const clean = sanitizeText(raw).replace(/\r?\n/g, " ");
  if (width <= 0) return "";
  if (visibleWidth(clean) <= width) return clean;
  if (width <= 1) return clean.slice(0, width);
  return clean.slice(0, width - 1) + "…";
}

function padRight(text: string, width: number): string {
  const vis = visibleWidth(text);
  return vis >= width ? text : text + " ".repeat(width - vis);
}

export function shortWorkspace(ws: string, branch?: string): string {
  const clean = ws.replace(/\\/g, "/");
  const prefix = clean.startsWith("/") ? "/" : "";
  const parts = clean.split("/").filter(Boolean);
  const tail = parts.length > 4 ? `${prefix}${parts.slice(0, 2).join("/")}/…/${parts.slice(-2).join("/")}` : clean;
  return branch ? `${tail} · ${branch}` : tail;
}

/**
 * Render inline Markdown (`**bold**`, `` `code` ``) cleanly into ANSI sequences
 * with zero raw `**` or backticks leaking to the screen.
 */
export function renderInlineMarkdown(
  line: string,
  baseBg?: string,
  pal: StudioPalette = studioPalette(),
): string {
  const { RESET, BOLD, BG_CANVAS, BG_CODE, FG_TEXT, FG_CODE } = pal;
  const bg = baseBg ?? BG_CANVAS;
  let out = "";
  let i = 0;
  while (i < line.length) {
    // Inline code: `...`
    if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      if (end > i + 1) {
        const code = line.slice(i + 1, end);
        out += `${BG_CODE}${FG_CODE} ${code} ${RESET}${bg}${FG_TEXT}`;
        i = end + 1;
        continue;
      }
    }
    // Bold: **...**
    if (line[i] === "*" && line[i + 1] === "*") {
      const end = line.indexOf("**", i + 2);
      if (end > i + 2) {
        const inner = line.slice(i + 2, end);
        out += `${BOLD}${FG_TEXT}${inner}${RESET}${bg}${FG_TEXT}`;
        i = end + 2;
        continue;
      }
    }
    out += line[i]!;
    i += 1;
  }
  return out;
}

/**
 * Render multi-line Markdown (headings, bullets, fenced code blocks, inline bold/code)
 * wrapped cleanly to `width` columns.
 */
export function renderMarkdownBlock(raw: string, width: number, pal: StudioPalette = studioPalette()): string[] {
  const { RESET, BOLD, BG_CANVAS, BG_CODE, FG_TEXT, FG_DIM, FG_TEAL, FG_CODE } = pal;
  const out: string[] = [];
  const safeW = Math.max(20, width);
  let inCode = false;

  for (const srcLine of raw.split(/\r?\n/)) {
    const trimmed = srcLine.trim();
    if (trimmed.startsWith("```")) {
      inCode = !inCode;
      if (inCode) {
        const lang = trimmed.slice(3).trim();
        out.push(`${BG_CODE}${FG_DIM} ${lang || "code"}${" ".repeat(Math.max(0, safeW - (lang || "code").length - 1))}${RESET}`);
      }
      continue;
    }
    if (inCode) {
      const codeStr = fitPlain(srcLine, safeW - 2);
      out.push(`${BG_CODE}${FG_CODE} ${padRight(codeStr, safeW - 1)}${RESET}`);
      continue;
    }
    if (trimmed === "") {
      out.push("");
      continue;
    }
    // Headings: ### Title
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const title = headingMatch[2]!.replace(/\*\*/g, "");
      for (const wl of wrapText(sanitizeText(title), safeW)) {
        out.push(`${BG_CANVAS}${FG_TEAL}${BOLD}${wl}${RESET}`);
      }
      continue;
    }
    // Standalone bold heading line: **Code & file work**
    const boldHeading = /^\*\*([^*]+)\*\*$/.exec(trimmed);
    if (boldHeading) {
      for (const wl of wrapText(sanitizeText(boldHeading[1]!), safeW)) {
        out.push(`${BG_CANVAS}${FG_TEXT}${BOLD}${wl}${RESET}`);
      }
      continue;
    }
    // Bullet item: - text or * text
    const bulletMatch = /^(\s*)[-*]\s+(.+)$/.exec(srcLine);
    if (bulletMatch) {
      const indent = " ".repeat(Math.min(4, bulletMatch[1]!.length));
      const bodyWrapped = wrapText(sanitizeText(bulletMatch[2]!), Math.max(12, safeW - indent.length - 3));
      bodyWrapped.forEach((wl, idx) => {
        const lead = idx === 0 ? `${indent}${FG_TEAL}• ${FG_TEXT}` : `${indent}  ${FG_TEXT}`;
        out.push(`${BG_CANVAS}${lead}${renderInlineMarkdown(wl, BG_CANVAS, pal)}${RESET}`);
      });
      continue;
    }
    // Normal paragraph
    for (const wl of wrapText(sanitizeText(srcLine), safeW)) {
      out.push(`${BG_CANVAS}${FG_TEXT}${renderInlineMarkdown(wl, BG_CANVAS, pal)}${RESET}`);
    }
  }
  return out;
}

/** Commands actually handled by Studio TUI's `executeSlash`. */
export const STUDIO_SUPPORTED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "exit",
  "quit",
  "clear",
  "new",
  "model",
  "models",
  "connect",
  "login",
  "auth",
  "effort",
  "variant",
  "plan",
  "mode",
  "theme",
  "themes",
  "agent",
  "config",
  "settings",
  "vim",
  "diff",
  "timeline",
  "find",
  "import",
  "status",
  "mcp",
  "session",
  "sessions",
  "fork",
  "rename",
  "changes",
  "apply",
  "discard",
  "context",
  "stats",
  "tokens",
  "unknown",
  "reconcile",
  "copy",
  "stash",
  "palette",
  "commands",
  "help",
  "autonomy",
  "files",
  "tasks",
  "think",
  "rewind",
  "export",
  "memory",
  "instructions",
  "focus",
  "btw",
  "skill",
  "commit",
  "notify",
  "image",
  "trust",
  "goal",
  "init",
  "worktree",
  "snapshot",
  "retry",
  "learn",
  "graph",
  "transcript",
]);

export function getSlashPopupMatches(input: string): Array<{ cmd: string; description: string }> {
  if (!input.startsWith("/") || /\s/.test(input)) return [];
  const typed = input.slice(1).toLowerCase();
  const rows: Array<{ cmd: string; description: string; prefix: boolean; score: number }> = [];
  for (const entry of BUILTIN_SLASH_REGISTRY) {
    if (entry.name === "?") continue;
    const lower = entry.name.toLowerCase();
    if (!STUDIO_SUPPORTED_SLASH_COMMANDS.has(lower)) continue;
    if (typed === "") {
      rows.push({ cmd: "/" + entry.name, description: entry.description, prefix: true, score: 1 });
    } else if (lower.startsWith(typed)) {
      rows.push({ cmd: "/" + entry.name, description: entry.description, prefix: true, score: 1000 - lower.length });
    } else {
      const s = fuzzyScore(typed, lower + " " + entry.description.toLowerCase());
      if (s >= 0) rows.push({ cmd: "/" + entry.name, description: entry.description, prefix: false, score: s });
    }
  }
  rows.sort((a, b) => Number(b.prefix) - Number(a.prefix) || b.score - a.score || a.cmd.localeCompare(b.cmd));
  return rows.map(({ cmd, description }) => ({ cmd, description }));
}

function readConfigProviders(): readonly ProviderRegistryEntry[] | undefined {
  try {
    const raw = readConfigFile()?.providers;
    return Array.isArray(raw) ? (raw as readonly ProviderRegistryEntry[]) : undefined;
  } catch {
    return undefined;
  }
}

export function getConnectOptions(query: string): ConnectProviderOption[] {
  const all: ConnectProviderOption[] = allCatalogProviders().map((p) => ({
    id: p.id,
    name: p.name,
    envVar: p.envVar,
    ...(p.keyPrefix ? { keyPrefix: p.keyPrefix } : {}),
    defaultModel: p.defaultModel,
    description: p.description,
    popular: p.popular,
  }));
  const q = query.trim().toLowerCase();
  if (!q) return all;
  return all.filter(
    (p) => fuzzyScore(q, `${p.name} ${p.id} ${p.envVar} ${p.description}`) >= 0,
  );
}

/** Resolve the effective `/model` modal scope (auto-falls back to `free` when nothing is connected). */
export function resolveModelModalScope(
  opts?: { env?: NodeJS.ProcessEnv; currentProvider?: string; showAll?: boolean; scope?: ModelModalScope },
): ModelModalScope {
  if (opts?.scope) return opts.scope;
  if (opts?.showAll === true) return "all";
  const env = opts?.env ?? process.env;
  const connected = connectedPickerModels(env, opts?.currentProvider);
  if (connected.length > 0) return "connected";
  if (!isFreeModelsDisabled(env) && freePickerModels(env).length > 0) return "free";
  return "connected";
}

export function getModelModalOptions(
  query: string,
  favorites: ReadonlySet<string>,
  recent: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv; currentProvider?: string; showAll?: boolean; scope?: ModelModalScope },
): CuratedModelOption[] {
  const q = query.trim().toLowerCase();
  const recentOrder = new Map(recent.map((id, i) => [id, i]));
  const env = opts?.env ?? process.env;
  const scope = resolveModelModalScope(opts);
  let list =
    scope === "all"
      ? [...allPickerModels()]
      : scope === "free"
        ? freePickerModels(env)
        : connectedPickerModels(env, opts?.currentProvider);
  if (q) {
    list = list
      .map((m) => ({ m, s: fuzzyScore(q, `${m.name} ${m.id} ${m.providerName} ${m.provider}`) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.m);
  } else {
    list.sort((a, b) => {
      const favDiff = Number(favorites.has(b.id)) - Number(favorites.has(a.id));
      if (favDiff !== 0) return favDiff;
      return (recentOrder.get(a.id) ?? 999) - (recentOrder.get(b.id) ?? 999);
    });
  }
  return list;
}

export function getPickerFilteredItems(
  items: readonly StudioPickerItem[],
  query: string,
): StudioPickerItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items
    .map((item) => ({ item, s: fuzzyScore(q, `${item.label} ${item.id} ${item.detail ?? ""}`) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.item);
}

function buildTranscriptLines(
  state: StudioState,
  contentW: number,
  pal: StudioPalette = studioPalette(),
): string[] {
  const { RESET, BOLD, BG_CANVAS, BG_SURFACE, BG_CODE, FG_TEXT, FG_MUTED, FG_DIM, FG_TEAL, FG_GREEN, FG_CODE } = pal;
  const transcriptLines: string[] = [];
  if (state.messages.length === 0) {
    transcriptLines.push("");
    transcriptLines.push(`${BG_CANVAS}${FG_MUTED}Ready in ${FG_TEXT}${fitPlain(state.workspace, contentW - 12)}${RESET}`);
    transcriptLines.push("");
    transcriptLines.push(`${BG_CANVAS}${FG_TEAL}• ${FG_TEXT}Ask a coding question or describe a task to start${RESET}`);
    transcriptLines.push(`${BG_CANVAS}${FG_TEAL}• ${FG_TEXT}Type ${BG_CODE}${FG_CODE} /model ${RESET}${BG_CANVAS}${FG_TEXT} to pick a model or ${BG_CODE}${FG_CODE} /connect ${RESET}${BG_CANVAS}${FG_TEXT} to link an API key${RESET}`);
    transcriptLines.push(`${BG_CANVAS}${FG_TEAL}• ${FG_TEXT}Press ${BG_CODE}${FG_CODE} Shift+Tab ${RESET}${BG_CANVAS}${FG_TEXT} to toggle Plan mode (staged diffs before writing)${RESET}`);
    return transcriptLines;
  }
  for (const msg of state.messages) {
    if (msg.role === "user") {
      transcriptLines.push(`${BG_SURFACE}${" ".repeat(contentW)}${RESET}`);
      for (const wl of wrapText(sanitizeText(msg.text), contentW - 4)) {
        transcriptLines.push(`${BG_SURFACE}${FG_TEXT}  ${padRight(wl, contentW - 2)}${RESET}`);
      }
      transcriptLines.push(`${BG_SURFACE}${" ".repeat(contentW)}${RESET}`);
      transcriptLines.push("");
    } else if (msg.role === "notice") {
      for (const wl of wrapText(sanitizeText(msg.text), contentW - 2)) {
        transcriptLines.push(`${BG_CANVAS}${FG_TEAL}· ${FG_MUTED}${wl}${RESET}`);
      }
      transcriptLines.push("");
    } else {
      transcriptLines.push(...renderMarkdownBlock(msg.text, contentW, pal));
      transcriptLines.push("");
    }
  }
  if (state.busy) {
    const spin = SPINNER_UNICODE[state.spinnerTick % SPINNER_UNICODE.length]!;
    transcriptLines.push(`${BG_CANVAS}${FG_GREEN}${spin} ${FG_TEXT}${BOLD}${state.busyLabel}${RESET}`);
    transcriptLines.push(`${BG_CANVAS}${FG_DIM}  Tip: Use /plan to review staged diffs before applying changes.${RESET}`);
  }
  return transcriptLines;
}

export function computeMaxScrollOffset(state: StudioState, cols: number, rows: number): number {
  const W = Math.max(44, Math.floor(cols));
  const H = Math.max(14, Math.floor(rows));
  const contentW = Math.max(36, W - 4);
  const composerTop = H - 6;
  const viewTop = 3;
  const viewH = Math.max(1, composerTop - viewTop - 1);
  const transcriptLines = buildTranscriptLines(state, contentW);
  return Math.max(0, transcriptLines.length - viewH);
}

/* ----------------------------- frame painter ---------------------------- */

/**
 * Pure full-screen frame renderer (`cols × rows`) returning one atomic ANSI string.
 */
export function renderStudioFrame(
  state: StudioState,
  cols: number,
  rows: number,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const pal = studioPalette(env);
  const {
    RESET,
    BOLD,
    BG_CANVAS,
    BG_SURFACE,
    BG_MODAL,
    BG_SEL,
    FG_SEL,
    FG_TEXT,
    FG_MUTED,
    FG_DIM,
    FG_BORDER,
    FG_TEAL,
    FG_GREEN,
    FG_AMBER,
  } = pal;
  const W = Math.max(44, Math.floor(cols));
  const H = Math.max(14, Math.floor(rows));
  const grid: string[] = Array.from({ length: H }, () => `${BG_CANVAS}${" ".repeat(W)}${RESET}`);
  const overlays: string[] = [];

  const putAt = (row: number, col: number, rendered: string): void => {
    if (row < 0 || row >= H) return;
    overlays.push(`\x1b[${row + 1};${Math.max(1, col + 1)}H${rendered}${RESET}`);
  };

  const padX = 2;
  const contentW = Math.max(36, W - padX * 2);

  // --- Top Header (Cursor-inspired clean minimal header, HorizonCode teal identity) ---
  const headerLeft = `${FG_TEAL}${BOLD}◆ HorizonCode${RESET}${BG_CANVAS} ${FG_DIM}v${state.version}`;
  const headerRight = `${FG_GREEN}● ${FG_MUTED}kernel ${state.kernelMode}  ${FG_DIM}${state.mcpCount} MCP`;
  const hGap = Math.max(1, contentW - visibleWidth(strip(headerLeft)) - visibleWidth(strip(headerRight)));
  putAt(0, padX, `${BG_CANVAS}${headerLeft}${" ".repeat(hGap)}${headerRight}`);
  putAt(
    1,
    padX,
    `${BG_CANVAS}${FG_DIM}Tip: Type / for commands · /model to switch models · /connect to add a provider · Shift+Tab for Plan mode`,
  );

  // --- Bottom Composer & 2-Line Cursor-Style Metadata Footer ---
  // Rows: H-6 (top border), H-5 (input row), H-4 (bottom border), H-3 (blank breathing room), H-2 (model + mode), H-1 (workspace + hints)
  const composerTop = H - 6;
  const innerW = contentW - 2; // inside `│ ... │`

  const topRule = `${BG_CANVAS}${FG_BORDER}╭${"─".repeat(innerW)}╮`;
  const botRule = `${BG_CANVAS}${FG_BORDER}╰${"─".repeat(innerW)}╯`;
  putAt(composerTop, padX, topRule);

  const rightHint = state.busy ? "ctrl+c to stop" : "";
  const promptLeftPlain = state.busy
    ? state.input === ""
      ? " → Add a follow-up"
      : ` → ${fitPlain(state.input, Math.max(8, innerW - rightHint.length - 6))}`
    : state.input === ""
      ? " → Ask HorizonCode anything…"
      : ` → ${fitPlain(state.input, Math.max(8, innerW - 6))}`;

  const showCursor = state.modal.kind === "none" && state.input !== "";
  const leftStyled = state.input === ""
    ? `${FG_TEAL} → ${FG_DIM}${promptLeftPlain.slice(3)}`
    : `${FG_TEAL} → ${FG_TEXT}${promptLeftPlain.slice(3)}${showCursor ? `${BG_SEL} ${BG_SURFACE}` : ""}`;
  const leftVis = visibleWidth(promptLeftPlain) + (showCursor ? 1 : 0);
  const rightStr = rightHint ? `${FG_DIM}${rightHint} ` : "";
  const rightVis = rightHint ? rightHint.length + 1 : 0;
  const midGap = Math.max(0, innerW - leftVis - rightVis);
  putAt(
    composerTop + 1,
    padX,
    `${BG_CANVAS}${FG_BORDER}│${BG_SURFACE}${leftStyled}${BG_SURFACE}${" ".repeat(midGap)}${rightStr}${BG_CANVAS}${FG_BORDER}│`,
  );
  putAt(composerTop + 2, padX, botRule);

  // 2-line Cursor-style footer below composer
  const vimPill = state.vim?.enabled
    ? state.vim.mode === "normal"
      ? `${FG_AMBER}${BOLD}[VIM NORMAL]${RESET}${BG_CANVAS}  `
      : `${FG_GREEN}${BOLD}[VIM INSERT]${RESET}${BG_CANVAS}  `
    : "";
  const activePerm = state.permissionMode ?? (state.planMode ? "plan" : "default");
  const modeLabel = state.planMode || activePerm === "plan"
    ? `${FG_AMBER}${BOLD}Plan Mode (Staged)`
    : activePerm === "full-auto"
      ? `${FG_GREEN}${BOLD}Build · Full-Auto`
      : activePerm === "accept-edits"
        ? `${FG_TEAL}${BOLD}Build · Accept-Edits`
        : activePerm === "read-only"
          ? `${FG_AMBER}${BOLD}Build · Read-Only`
          : activePerm === "bypass-permissions"
            ? `${FG_AMBER}${BOLD}Build · Bypass`
            : `${FG_TEAL}${BOLD}Build · Guarded`;
  const modePill = `${vimPill}${modeLabel}`;
  const modelLineLeft = `${FG_MUTED}${fitPlain(state.model, Math.max(14, contentW - 44))} ${FG_DIM}· ${state.provider} · ${state.effort}`;
  const f1Gap = Math.max(1, contentW - visibleWidth(strip(modelLineLeft)) - visibleWidth(strip(modePill)));
  putAt(H - 2, padX, `${BG_CANVAS}${modelLineLeft}${" ".repeat(f1Gap)}${modePill}`);

  if (state.leaderHint) {
    putAt(H - 1, padX, `${BG_CANVAS}${FG_TEAL}${fitPlain(state.leaderHint, contentW)}`);
  } else {
    const wsLeft = `${FG_DIM}${fitPlain(shortWorkspace(state.workspace, state.branch), Math.max(16, contentW - 42))}`;
    const hintsRight = `${FG_DIM}shift+tab mode · ctrl+p cmds · @ mention · /vim`;
    const f2Gap = Math.max(1, contentW - visibleWidth(strip(wsLeft)) - visibleWidth(strip(hintsRight)));
    putAt(H - 1, padX, `${BG_CANVAS}${wsLeft}${" ".repeat(f2Gap)}${hintsRight}`);
  }

  // --- Main Conversation Canvas (rows 3 .. composerTop - 1) ---
  const viewTop = 3;
  const viewH = Math.max(1, composerTop - viewTop - 1);
  const transcriptLines = buildTranscriptLines(state, contentW, pal);

  const maxScroll = Math.max(0, transcriptLines.length - viewH);
  const offset = Math.min(maxScroll, Math.max(0, state.scrollOffset));
  const startIdx = Math.max(0, transcriptLines.length - viewH - offset);
  const visibleSlice = transcriptLines.slice(startIdx, startIdx + viewH);
  visibleSlice.forEach((line, i) => {
    putAt(viewTop + i, padX, line);
  });
  if (offset > 0) {
    const badge = ` ↑ ${offset} line${offset === 1 ? "" : "s"} above · wheel / PgDn / End `;
    const bx = Math.max(padX, W - padX - visibleWidth(badge));
    putAt(Math.max(viewTop, composerTop - 1), bx, `${BG_SEL}${FG_SEL}${badge}`);
  }

  // --- Floating `/` Command Popup Anchored Directly Above Composer ---
  if (state.modal.kind === "none") {
    const slashHits = getSlashPopupMatches(state.input);
    if (slashHits.length > 0) {
      const maxRows = Math.min(9, slashHits.length, Math.max(3, composerTop - viewTop));
      const sel = Math.min(Math.max(0, state.slashIndex), slashHits.length - 1);
      const start = sel >= maxRows ? sel - maxRows + 1 : 0;
      const slice = slashHits.slice(start, start + maxRows);
      const popupTop = Math.max(1, composerTop - slice.length - 2);
      const cmdCol = 16;

      putAt(popupTop, padX, `${BG_CANVAS}${FG_BORDER}╭${"─".repeat(innerW)}╮`);
      slice.forEach((item, i) => {
        const isSel = start + i === sel;
        const cmdStr = padRight(item.cmd, cmdCol);
        const descStr = fitPlain(item.description, Math.max(8, innerW - cmdCol - 3));
        if (isSel) {
          const rowText = padRight(` ${cmdStr}${descStr}`, innerW);
          putAt(popupTop + 1 + i, padX, `${BG_CANVAS}${FG_BORDER}│${BG_SEL}${FG_SEL}${rowText}${RESET}${BG_CANVAS}${FG_BORDER}│`);
        } else {
          const rowText = padRight(` ${FG_TEXT}${cmdStr}${FG_MUTED}${descStr}`, innerW);
          putAt(popupTop + 1 + i, padX, `${BG_CANVAS}${FG_BORDER}│${BG_MODAL}${rowText}${BG_CANVAS}${FG_BORDER}│`);
        }
      });
      putAt(popupTop + 1 + slice.length, padX, `${BG_CANVAS}${FG_BORDER}╰${"─".repeat(innerW)}╯`);
    } else {
      const mentionHit = extractMentionQuery(state.input);
      if (mentionHit && state.mentionItems && state.mentionItems.length > 0) {
        const mHits = filterMentionItems(state.mentionItems, mentionHit.query, 9);
        if (mHits.length > 0) {
          const maxRows = Math.min(9, mHits.length, Math.max(3, composerTop - viewTop));
          const sel = Math.min(Math.max(0, state.mentionIndex ?? 0), mHits.length - 1);
          const start = sel >= maxRows ? sel - maxRows + 1 : 0;
          const slice = mHits.slice(start, start + maxRows);
          const popupTop = Math.max(1, composerTop - slice.length - 2);
          const tagCol = 10;

          putAt(popupTop, padX, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(innerW)}╮`);
          slice.forEach((item, i) => {
            const isSel = start + i === sel;
            const kindTag = padRight(`[${item.kind}]`, tagCol);
            const labelStr = fitPlain(`@${item.label}`, Math.max(10, innerW - tagCol - 4));
            if (isSel) {
              const rowText = padRight(` ${kindTag}${labelStr}`, innerW);
              putAt(popupTop + 1 + i, padX, `${BG_CANVAS}${FG_TEAL}│${BG_SEL}${FG_SEL}${rowText}${RESET}${BG_CANVAS}${FG_TEAL}│`);
            } else {
              const tagColor = item.kind === "skill" ? FG_AMBER : item.kind === "mcp" ? FG_GREEN : FG_TEAL;
              const rowText = padRight(` ${tagColor}${kindTag}${FG_TEXT}${labelStr}`, innerW);
              putAt(popupTop + 1 + i, padX, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${rowText}${BG_CANVAS}${FG_TEAL}│`);
            }
          });
          putAt(popupTop + 1 + slice.length, padX, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(innerW)}╯`);
        }
      }
    }
  }

  // --- Centered Rounded Modal: Connect a Provider (/connect) ---
  if (state.modal.kind === "connect") {
    const mW = Math.min(72, Math.max(48, W - 8));
    const mInner = mW - 2;
    const providers = getConnectOptions(state.modal.query);
    const configProviders = readConfigProviders();

    if (state.modal.oauthPending) {
      const op = state.modal.oauthPending;
      const mH = Math.min(H - 4, 13);
      const mx = Math.max(0, Math.floor((W - mW) / 2));
      const my = Math.max(1, Math.floor((H - mH) / 2));
      putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
      for (let r = 1; r < mH - 1; r += 1) {
        putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
      }
      putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);
      const titleLeft = `${FG_TEXT}${BOLD}${fitPlain(op.provider.name, mInner - 14)} ${FG_DIM}OAuth`;
      const titleRight = `${FG_DIM}esc`;
      const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
      putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);
      putAt(my + 3, mx + 3, `${BG_MODAL}${FG_TEAL}${BOLD}${fitPlain(op.method.label, mInner - 4)}`);
      if (op.userCode) {
        putAt(my + 5, mx + 3, `${BG_MODAL}${FG_MUTED}Code: ${BG_SEL}${FG_SEL} ${op.userCode} ${RESET}${BG_MODAL}`);
      }
      if (op.url) {
        putAt(my + (op.userCode ? 7 : 5), mx + 3, `${BG_MODAL}${FG_TEXT}${fitPlain(op.url, mInner - 4)}`);
      }
      const statusColor = op.error ? FG_AMBER : FG_GREEN;
      const spin = op.error ? "!" : SPINNER_UNICODE[state.spinnerTick % SPINNER_UNICODE.length]!;
      putAt(
        my + mH - 4,
        mx + 3,
        `${BG_MODAL}${statusColor}${spin} ${fitPlain(op.error ?? op.status, mInner - 6)}`,
      );
      putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_DIM}esc cancel`);
    } else if (state.modal.choosingMethodFor) {
      const target = state.modal.choosingMethodFor;
      const methods = resolveProviderConnectMethods(target, { env, configProviders });
      const mH = Math.min(H - 4, 8 + Math.min(10, Math.max(1, methods.length)));
      const mx = Math.max(0, Math.floor((W - mW) / 2));
      const my = Math.max(1, Math.floor((H - mH) / 2));
      putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
      for (let r = 1; r < mH - 1; r += 1) {
        putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
      }
      putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);
      const titleLeft = `${FG_TEXT}${BOLD}Connect ${fitPlain(target.name, mInner - 18)}`;
      const titleRight = `${FG_DIM}esc back`;
      const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 8);
      putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);
      putAt(my + 3, mx + 3, `${BG_MODAL}${FG_DIM}Choose connection method:`);

      const sel = Math.min(Math.max(0, state.modal.methodIndex ?? 0), Math.max(0, methods.length - 1));
      const rowW = mInner - 2;
      methods.forEach((meth, i) => {
        const isSel = i === sel;
        const badge = !meth.ready ? "setup needed" : meth.kind === "device" || meth.kind === "pkce" ? "OAuth" : meth.kind === "free" ? "Free" : "";
        const maxLeft = Math.max(14, rowW - badge.length - 4);
        const label = fitPlain(meth.label, maxLeft);
        if (isSel) {
          const leftPlain = `  ${label}`;
          const gap = Math.max(1, rowW - visibleWidth(leftPlain) - badge.length - 1);
          putAt(my + 5 + i, mx + 2, `${BG_SEL}${FG_SEL}${leftPlain}${" ".repeat(gap)}${badge} `);
        } else {
          const leftColor = meth.ready ? FG_TEXT : FG_DIM;
          const leftStr = `  ${leftColor}${label}`;
          const gap = Math.max(1, rowW - visibleWidth(strip(leftStr)) - badge.length - 1);
          putAt(my + 5 + i, mx + 2, `${BG_MODAL}${leftStr}${" ".repeat(gap)}${FG_MUTED}${badge} `);
        }
      });
      const selMethod = methods[sel];
      if (selMethod) {
        putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_DIM}${fitPlain(selMethod.description, mInner - 4)}`);
      }
    } else if (state.modal.enteringKeyFor) {
      const target = state.modal.enteringKeyFor;
      const mH = 10;
      const mx = Math.max(0, Math.floor((W - mW) / 2));
      const my = Math.max(1, Math.floor((H - mH) / 2));
      putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
      for (let r = 1; r < mH - 1; r += 1) {
        putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
      }
      putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);
      const titleLeft = `${FG_TEXT}${BOLD}Connect Provider ${FG_DIM}(${providers.length} models.dev)`;
      const titleRight = `${FG_DIM}esc`;
      const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
      putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);
      const masked = state.modal.keyBuf ? "•".repeat(Math.min(34, state.modal.keyBuf.length)) : "";
      const envPathLabel = process.platform === "win32" ? "%USERPROFILE%\\.config\\horizon\\env" : "~/.config/horizon/env";
      putAt(my + 3, mx + 3, `${BG_MODAL}${FG_TEAL}${BOLD}${target.name} ${FG_MUTED}(${target.envVar})`);
      putAt(my + 5, mx + 3, `${BG_MODAL}${FG_TEXT}→ ${masked}${BG_SEL} ${BG_MODAL}`);
      putAt(my + 7, mx + 3, `${BG_MODAL}${FG_DIM}Enter saves to ${envPathLabel} (0600) & hot-swaps live · Esc back`);
    } else {
      // Build sectioned rows: "Popular" header + popular providers, then "Services" header + remaining providers
      type ConnectDisplayRow =
        | { kind: "header"; label: string }
        | { kind: "provider"; provider: ConnectProviderOption; providerIndex: number };
      const displayRows: ConnectDisplayRow[] = [];
      let addedPopular = false;
      let addedServices = false;
      providers.forEach((p, idx) => {
        if (p.popular && !addedPopular) {
          displayRows.push({ kind: "header", label: "Popular" });
          addedPopular = true;
        } else if (!p.popular && !addedServices) {
          displayRows.push({ kind: "header", label: "Services" });
          addedServices = true;
        }
        displayRows.push({ kind: "provider", provider: p, providerIndex: idx });
      });

      const mH = Math.min(H - 4, 8 + Math.min(16, Math.max(2, displayRows.length)));
      const mx = Math.max(0, Math.floor((W - mW) / 2));
      const my = Math.max(1, Math.floor((H - mH) / 2));

      putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
      for (let r = 1; r < mH - 1; r += 1) {
        putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
      }
      putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);

      const titleLeft = `${FG_TEXT}${BOLD}Connect Provider ${FG_DIM}(${providers.length} models.dev)`;
      const titleRight = `${FG_DIM}esc`;
      const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
      putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);

      const searchStr =
        state.modal.query === ""
          ? `${BG_SEL}${FG_SEL}S${RESET}${BG_MODAL}${FG_DIM}earch providers…`
          : `${FG_TEXT}${fitPlain(state.modal.query, mInner - 6)}${BG_SEL} ${BG_MODAL}`;
      putAt(my + 3, mx + 3, `${BG_MODAL}${searchStr}`);

      const avail = new Set<string>([...detectAvailableProviders(env), ...detectConfiguredPresets(env)]);
      const maxRows = Math.max(1, mH - 7);
      const sel = Math.min(Math.max(0, state.modal.index), Math.max(0, providers.length - 1));
      const selRowIdx = Math.max(
        0,
        displayRows.findIndex((r) => r.kind === "provider" && r.providerIndex === sel),
      );
      const startRow = selRowIdx >= maxRows ? selRowIdx - maxRows + 1 : 0;
      const visibleRows = displayRows.slice(startRow, startRow + maxRows);
      const rowW = mInner - 2;

      if (visibleRows.length === 0) {
        putAt(my + 5, mx + 3, `${BG_MODAL}${FG_DIM}No matching providers`);
      } else {
        visibleRows.forEach((row, i) => {
          if (row.kind === "header") {
            putAt(my + 5 + i, mx + 3, `${BG_MODAL}${FG_TEAL}${BOLD}${row.label}`);
            return;
          }
          const p = row.provider;
          const isSel = row.providerIndex === sel;
          const hasOAuth = hasStoredOAuthToken(p.id);
          const hasKey =
            p.id === "ollama"
              ? Boolean(env.OLLAMA_HOST?.trim()) || avail.has("ollama")
              : Boolean(env[p.envVar]?.trim()) || avail.has(p.id);
          const connected = hasKey || hasOAuth;
          const rightTag = hasKey
            ? `$${p.envVar}`
            : hasOAuth
              ? "OAuth"
              : p.id === "opencode" && !isFreeModelsDisabled(env)
                ? "Free · API key"
                : p.id === "github-copilot"
                  ? "Device OAuth"
                  : "";
          const maxLeft = Math.max(14, rowW - rightTag.length - 4);
          const nameFitted = fitPlain(p.name, maxLeft);
          if (isSel) {
            const leftPlain = ` ${connected ? "✓" : " "} ${nameFitted}`;
            const gap = Math.max(1, rowW - visibleWidth(leftPlain) - rightTag.length - 1);
            putAt(my + 5 + i, mx + 2, `${BG_SEL}${FG_SEL}${leftPlain}${" ".repeat(gap)}${rightTag} `);
          } else {
            const leftStr = ` ${connected ? `${FG_GREEN}✓` : " "} ${FG_TEXT}${nameFitted}`;
            const gap = Math.max(1, rowW - visibleWidth(strip(leftStr)) - rightTag.length - 1);
            putAt(my + 5 + i, mx + 2, `${BG_MODAL}${leftStr}${" ".repeat(gap)}${FG_MUTED}${rightTag} `);
          }
        });
      }
      putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_TEXT}enter ${FG_DIM}connect   ${FG_TEXT}↑↓ ${FG_DIM}navigate   ${FG_TEXT}esc ${FG_DIM}close`);
    }
  }

  // --- Centered Rounded Modal: Select Model (/model) ---
  if (state.modal.kind === "model") {
    const mW = Math.min(78, Math.max(52, W - 8));
    const scope = resolveModelModalScope({
      env,
      currentProvider: state.provider,
      showAll: state.modal.showAll,
      scope: state.modal.scope,
    });
    const models = getModelModalOptions(state.modal.query, state.modal.favorites, state.modal.recent, {
      env,
      currentProvider: state.provider,
      scope,
    });
    const hasSubtitle = scope === "free";
    const mH = Math.min(H - 4, (hasSubtitle ? 12 : 11) + Math.min(13, Math.max(1, models.length)));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));
    const mInner = mW - 2;

    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);

    const scopeLabel =
      scope === "all"
        ? `${FG_AMBER}[all · ${models.length}]`
        : scope === "free"
          ? `${FG_TEAL}[free · ${models.length}]`
          : `${FG_GREEN}[connected · ${models.length}]`;
    const titlePrefix = scope === "free" ? "Free models" : "Select Model";
    const titleLeft = `${FG_TEXT}${BOLD}${titlePrefix} ${scopeLabel}`;
    const titleRight = `${FG_DIM}esc`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);
    if (hasSubtitle) {
      putAt(my + 2, mx + 3, `${BG_MODAL}${FG_DIM}Connect a provider for access to more models`);
    }

    const searchRow = hasSubtitle ? my + 4 : my + 3;
    const listTop = hasSubtitle ? my + 6 : my + 5;
    const searchStr =
      state.modal.query === ""
        ? `${BG_SEL}${FG_SEL}S${RESET}${BG_MODAL}${FG_DIM}earch models…`
        : `${FG_TEXT}${fitPlain(state.modal.query, mInner - 6)}${BG_SEL} ${BG_MODAL}`;
    putAt(searchRow, mx + 3, `${BG_MODAL}${searchStr}`);

    const avail = new Set<string>([...detectAvailableProviders(env), ...detectConfiguredPresets(env)]);
    const maxItems = Math.max(1, mH - (hasSubtitle ? 10 : 9));
    const sel = Math.min(Math.max(0, state.modal.index), Math.max(0, models.length - 1));
    const start = sel >= maxItems ? sel - maxItems + 1 : 0;
    const slice = models.slice(start, start + maxItems);
    const selectedModel = models[sel];
    if (slice.length === 0) {
      const emptyMsg =
        scope === "connected"
          ? "No connected models — press Ctrl+A to /connect or Tab for free/all"
          : "No matching models — press Ctrl+A to /connect";
      putAt(listTop, mx + 3, `${BG_MODAL}${FG_DIM}${fitPlain(emptyMsg, mInner - 4)}`);
    } else {
      slice.forEach((m, i) => {
        const isSel = start + i === sel;
        const ready = isModelProviderConfigured(m, avail, env);
        const fav = state.modal.kind === "model" && state.modal.favorites.has(m.id) ? "★ " : "";
        const rightTag =
          m.id === state.model
            ? "active"
            : m.isFree && (m.wizardProviderId ?? m.provider) === "opencode"
              ? "Free"
              : ready
                ? m.providerName
                : `${m.providerName} (no key)`;
        const rowW = mInner - 2;
        const maxLeft = Math.max(12, rowW - rightTag.length - 4);
        const nameText = fitPlain(m.name, maxLeft);
        if (isSel) {
          const leftPlain = `  ${fav}${nameText}`;
          const gap = Math.max(1, rowW - visibleWidth(leftPlain) - rightTag.length - 1);
          putAt(listTop + i, mx + 2, `${BG_SEL}${FG_SEL}${leftPlain}${" ".repeat(gap)}${rightTag} `);
        } else {
          const mark = m.id === state.model ? `${FG_TEAL}● ` : ready ? `${FG_GREEN}✓ ` : `${FG_DIM}  `;
          const leftStr = `${mark}${FG_AMBER}${fav}${FG_TEXT}${nameText}`;
          const gap = Math.max(1, rowW - visibleWidth(strip(leftStr)) - rightTag.length - 1);
          putAt(listTop + i, mx + 2, `${BG_MODAL}${leftStr}${" ".repeat(gap)}${FG_MUTED}${rightTag} `);
        }
      });
    }
    // Selected model capability/context strip (e.g. "Text, Image · 200K · Reasoning")
    const capStrip = formatModelCapabilityStrip(selectedModel);
    if (capStrip) {
      putAt(my + mH - 3, mx + 3, `${BG_MODAL}${FG_MUTED}${fitPlain(capStrip, mInner - 4)}`);
    }
    putAt(
      my + mH - 2,
      mx + 3,
      `${BG_MODAL}${FG_TEXT}enter ${FG_DIM}select   ${FG_TEXT}tab ${FG_DIM}scope   ${FG_TEXT}ctrl+a ${FG_DIM}connect   ${FG_TEXT}ctrl+f ${FG_DIM}fav`,
    );
  }

  // --- Centered Rounded Modal: Generic Interactive Picker (/theme, /agent, /mode, /effort, /sessions) ---
  if (state.modal.kind === "picker") {
    const pm = state.modal;
    const filtered = getPickerFilteredItems(pm.items, pm.query);
    const mW = Math.min(72, Math.max(46, W - 10));
    const mInner = mW - 2;
    const hasSub = Boolean(pm.subtitle);
    const mH = Math.min(H - 4, (hasSub ? 10 : 9) + Math.min(12, Math.max(1, filtered.length)));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));

    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);

    const titleLeft = `${FG_TEXT}${BOLD}${fitPlain(pm.title, mInner - 10)}`;
    const titleRight = `${FG_DIM}esc`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);
    if (pm.subtitle) {
      putAt(my + 2, mx + 3, `${BG_MODAL}${FG_DIM}${fitPlain(pm.subtitle, mInner - 4)}`);
    }

    const searchRow = hasSub ? my + 4 : my + 3;
    const listTop = hasSub ? my + 6 : my + 5;
    const searchStr =
      pm.query === ""
        ? `${BG_SEL}${FG_SEL}S${RESET}${BG_MODAL}${FG_DIM}earch…`
        : `${FG_TEXT}${fitPlain(pm.query, mInner - 6)}${BG_SEL} ${BG_MODAL}`;
    putAt(searchRow, mx + 3, `${BG_MODAL}${searchStr}`);

    const maxItems = Math.max(1, mH - (hasSub ? 8 : 7));
    const sel = Math.min(Math.max(0, pm.index), Math.max(0, filtered.length - 1));
    const start = sel >= maxItems ? sel - maxItems + 1 : 0;
    const slice = filtered.slice(start, start + maxItems);
    const rowW = mInner - 2;

    if (slice.length === 0) {
      putAt(listTop, mx + 3, `${BG_MODAL}${FG_DIM}No matching options`);
    } else {
      slice.forEach((item, i) => {
        const isSel = start + i === sel;
        const rightTag = item.detail ? fitPlain(item.detail, Math.floor(rowW / 2)) : "";
        const maxLeft = Math.max(12, rowW - rightTag.length - 4);
        const labelText = fitPlain(item.label, maxLeft);
        if (isSel) {
          const leftPlain = ` ${item.active ? "●" : " "} ${labelText}`;
          const gap = Math.max(1, rowW - visibleWidth(leftPlain) - rightTag.length - 1);
          putAt(listTop + i, mx + 2, `${BG_SEL}${FG_SEL}${leftPlain}${" ".repeat(gap)}${rightTag} `);
        } else {
          const mark = item.active ? `${FG_TEAL}● ` : "  ";
          const leftStr = ` ${mark}${FG_TEXT}${labelText}`;
          const gap = Math.max(1, rowW - visibleWidth(strip(leftStr)) - rightTag.length - 1);
          putAt(listTop + i, mx + 2, `${BG_MODAL}${leftStr}${" ".repeat(gap)}${FG_MUTED}${rightTag} `);
        }
      });
    }
    putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_TEXT}enter ${FG_DIM}select   ${FG_TEXT}↑↓ ${FG_DIM}navigate   ${FG_TEXT}esc ${FG_DIM}cancel`);
  }

  // --- Centered Rounded Modal: Interactive Diff Viewer (/diff) ---
  if (state.modal.kind === "diff") {
    const dm = state.modal;
    const mW = Math.min(108, Math.max(58, W - 6));
    const mH = Math.min(H - 4, Math.max(14, H - 6));
    const mInner = mW - 2;
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));
    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);
    const titleLeft = `${FG_TEXT}${BOLD}Workspace Diff ${FG_DIM}(${dm.files.length} file${dm.files.length === 1 ? "" : "s"})`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${FG_DIM}esc`);

    const bodyH = Math.max(3, mH - 6);
    if (dm.files.length === 0) {
      putAt(my + 3, mx + 3, `${BG_MODAL}${FG_DIM}Working tree is clean — no git or staged plan diffs.`);
    } else {
      const treeW = Math.min(34, Math.max(20, Math.floor(mInner * 0.34)));
      const hunkW = Math.max(16, mInner - treeW - 5);
      const selIdx = Math.min(Math.max(0, dm.fileIndex), dm.files.length - 1);
      const activeFile = dm.files[selIdx]!;
      const fStart = selIdx >= bodyH ? selIdx - bodyH + 1 : 0;
      dm.files.slice(fStart, fStart + bodyH).forEach((f, i) => {
        const isSel = fStart + i === selIdx;
        const stats = `+${f.additions}/-${f.deletions}`;
        const nameStr = fitPlain(f.path, Math.max(8, treeW - stats.length - 3));
        if (isSel) {
          const row = padRight(` ${nameStr} ${stats}`, treeW);
          putAt(my + 3 + i, mx + 2, `${BG_SEL}${FG_SEL}${row}`);
        } else {
          const gap = Math.max(1, treeW - nameStr.length - stats.length - 2);
          putAt(my + 3 + i, mx + 2, `${BG_MODAL} ${FG_TEXT}${nameStr}${" ".repeat(gap)}${FG_MUTED}${stats}`);
        }
      });
      for (let r = 0; r < bodyH; r += 1) {
        putAt(my + 3 + r, mx + 2 + treeW + 1, `${BG_MODAL}${FG_BORDER}│`);
      }
      const hScroll = Math.max(0, Math.min(dm.hunkScroll, Math.max(0, activeFile.lines.length - bodyH)));
      activeFile.lines.slice(hScroll, hScroll + bodyH).forEach((line, i) => {
        const fitted = fitPlain(line, hunkW);
        const color = line.startsWith("+") && !line.startsWith("+++")
          ? FG_GREEN
          : line.startsWith("-") && !line.startsWith("---")
            ? FG_AMBER
            : line.startsWith("@@")
              ? FG_TEAL
              : FG_TEXT;
        putAt(my + 3 + i, mx + 2 + treeW + 3, `${BG_MODAL}${color}${fitted}`);
      });
    }
    putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_TEXT}↑↓ ${FG_DIM}files   ${FG_TEXT}j/k ${FG_DIM}scroll hunk   ${FG_TEXT}esc ${FG_DIM}close`);
  }

  // --- Centered Rounded Modal: Conversation Timeline (/timeline) ---
  if (state.modal.kind === "timeline") {
    const tm = state.modal;
    const mW = Math.min(78, Math.max(50, W - 8));
    const mInner = mW - 2;
    const mH = Math.min(H - 4, 8 + Math.min(12, Math.max(1, tm.entries.length)));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));
    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);
    const titleLeft = `${FG_TEXT}${BOLD}Timeline ${FG_DIM}(${tm.entries.length} turn${tm.entries.length === 1 ? "" : "s"})`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${FG_DIM}esc`);
    const maxRows = Math.max(1, mH - 6);
    if (tm.entries.length === 0) {
      putAt(my + 3, mx + 3, `${BG_MODAL}${FG_DIM}No user turns yet in this session.`);
    } else {
      const sel = Math.min(Math.max(0, tm.index), tm.entries.length - 1);
      const start = sel >= maxRows ? sel - maxRows + 1 : 0;
      const rowW = mInner - 2;
      tm.entries.slice(start, start + maxRows).forEach((entry, i) => {
        const isSel = start + i === sel;
        const right = entry.hasReply ? `${entry.replyChars} chars` : "pending";
        const leftText = fitPlain(`#${entry.turnNumber} ${entry.prompt}`, Math.max(12, rowW - right.length - 4));
        if (isSel) {
          const gap = Math.max(1, rowW - visibleWidth(`  ${leftText}`) - right.length - 1);
          putAt(my + 3 + i, mx + 2, `${BG_SEL}${FG_SEL}  ${leftText}${" ".repeat(gap)}${right} `);
        } else {
          const gap = Math.max(1, rowW - visibleWidth(`  ${leftText}`) - right.length - 1);
          putAt(my + 3 + i, mx + 2, `${BG_MODAL}  ${FG_TEXT}${leftText}${" ".repeat(gap)}${FG_MUTED}${right} `);
        }
      });
    }
    putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_TEXT}enter ${FG_DIM}jump   ${FG_TEXT}f ${FG_DIM}fork   ${FG_TEXT}r ${FG_DIM}rewind   ${FG_TEXT}esc ${FG_DIM}close`);
  }

  // --- Centered Rounded Modal: Transcript Search (/find) ---
  if (state.modal.kind === "find") {
    const fm = state.modal;
    const matches = searchTranscriptMessages(state.messages, fm.query);
    const mW = Math.min(78, Math.max(50, W - 8));
    const mInner = mW - 2;
    const mH = Math.min(H - 4, 9 + Math.min(12, Math.max(1, matches.length)));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));
    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);
    const titleLeft = `${FG_TEXT}${BOLD}Find in Transcript ${FG_DIM}(${matches.length} match${matches.length === 1 ? "" : "es"})`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${FG_DIM}esc`);
    const searchStr = fm.query === ""
      ? `${BG_SEL}${FG_SEL}S${RESET}${BG_MODAL}${FG_DIM}earch transcript…`
      : `${FG_TEXT}${fitPlain(fm.query, mInner - 6)}${BG_SEL} ${BG_MODAL}`;
    putAt(my + 3, mx + 3, `${BG_MODAL}${searchStr}`);
    const maxRows = Math.max(1, mH - 7);
    if (matches.length === 0) {
      putAt(my + 5, mx + 3, `${BG_MODAL}${FG_DIM}${fm.query ? "No matches" : "Type to search messages…"}`);
    } else {
      const sel = Math.min(Math.max(0, fm.index), matches.length - 1);
      const start = sel >= maxRows ? sel - maxRows + 1 : 0;
      const rowW = mInner - 2;
      matches.slice(start, start + maxRows).forEach((m, i) => {
        const isSel = start + i === sel;
        const prefix = `[${m.role}] `;
        const snip = fitPlain(m.snippet, Math.max(10, rowW - prefix.length - 3));
        if (isSel) {
          putAt(my + 5 + i, mx + 2, `${BG_SEL}${FG_SEL}${padRight(` ${prefix}${snip}`, rowW)}`);
        } else {
          putAt(my + 5 + i, mx + 2, `${BG_MODAL} ${FG_TEAL}${prefix}${FG_TEXT}${snip}`);
        }
      });
    }
    putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_TEXT}enter ${FG_DIM}jump   ${FG_TEXT}↑↓ ${FG_DIM}navigate   ${FG_TEXT}esc ${FG_DIM}close`);
  }

  // --- Centered Rounded Modal: External Agent Migration (/import) ---
  if (state.modal.kind === "import") {
    const im = state.modal;
    const mW = Math.min(80, Math.max(52, W - 8));
    const mInner = mW - 2;
    const mH = Math.min(H - 4, 9 + Math.min(12, Math.max(1, im.items.length)));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));
    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);
    const titleLeft = `${FG_TEXT}${BOLD}Import External Agent Configs ${FG_DIM}(${im.selected.size}/${im.items.length} selected)`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${FG_DIM}esc`);
    putAt(my + 2, mx + 3, `${BG_MODAL}${FG_DIM}Claude Code · Codex · OpenCode rules, MCP servers & skills`);
    const maxRows = Math.max(1, mH - 7);
    if (im.items.length === 0) {
      putAt(my + 4, mx + 3, `${BG_MODAL}${FG_DIM}No external Claude Code, Codex, or OpenCode configs found.`);
    } else {
      const sel = Math.min(Math.max(0, im.index), im.items.length - 1);
      const start = sel >= maxRows ? sel - maxRows + 1 : 0;
      const rowW = mInner - 2;
      im.items.slice(start, start + maxRows).forEach((item, i) => {
        const idx = start + i;
        const isSel = idx === sel;
        const box = im.selected.has(idx) ? "[x]" : "[ ]";
        const tag = `${item.source}/${item.kind}`;
        const label = fitPlain(`${box} ${item.label}`, Math.max(12, rowW - tag.length - 4));
        if (isSel) {
          const gap = Math.max(1, rowW - visibleWidth(` ${label}`) - tag.length - 1);
          putAt(my + 4 + i, mx + 2, `${BG_SEL}${FG_SEL} ${label}${" ".repeat(gap)}${tag} `);
        } else {
          const gap = Math.max(1, rowW - visibleWidth(` ${label}`) - tag.length - 1);
          putAt(my + 4 + i, mx + 2, `${BG_MODAL} ${FG_TEXT}${label}${" ".repeat(gap)}${FG_MUTED}${tag} `);
        }
      });
    }
    putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_TEXT}space ${FG_DIM}toggle   ${FG_TEXT}enter ${FG_DIM}import   ${FG_TEXT}esc ${FG_DIM}cancel`);
  }

  // --- Centered Rounded Modal: Tool Approval ---
  if (state.modal.kind === "approval") {
    const mW = Math.min(78, Math.max(48, W - 8));
    const mInner = mW - 2;
    const bodyW = Math.max(20, mInner - 4);
    const wrappedBody: string[] = [];
    for (const line of state.modal.lines) {
      for (const wl of wrapText(sanitizeText(line), bodyW)) {
        wrappedBody.push(wl);
      }
    }
    const maxBodyRows = Math.max(2, H - 10);
    const visibleBody = wrappedBody.slice(0, maxBodyRows);
    const mH = Math.min(H - 4, 6 + Math.max(1, visibleBody.length));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));

    putAt(my, mx, `${BG_CANVAS}${FG_AMBER}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_AMBER}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_AMBER}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_AMBER}╰${"─".repeat(mInner)}╯`);

    const titleLeft = `${FG_AMBER}${BOLD}⚠ ${fitPlain(state.modal.title, mInner - 14)}`;
    const titleRight = `${FG_DIM}esc deny`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 8);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);

    visibleBody.forEach((line, i) => {
      putAt(my + 3 + i, mx + 3, `${BG_MODAL}${FG_TEXT}${fitPlain(line, bodyW)}`);
    });

    const footerHints = state.modal.canAlways
      ? `${FG_GREEN}${BOLD}y ${FG_DIM}approve once   ${FG_TEAL}${BOLD}a ${FG_DIM}always (session)   ${FG_AMBER}${BOLD}n ${FG_DIM}deny`
      : `${FG_GREEN}${BOLD}y ${FG_DIM}approve once   ${FG_AMBER}${BOLD}n ${FG_DIM}deny`;
    putAt(my + mH - 2, mx + 3, `${BG_MODAL}${footerHints}`);
  }

  // --- Centered Rounded Modal: Ask User (Clarification) ---
  if (state.modal.kind === "question") {
    const mW = Math.min(78, Math.max(48, W - 8));
    const mInner = mW - 2;
    const bodyW = Math.max(20, mInner - 4);
    const wrappedBody: string[] = [];
    for (const line of state.modal.lines) {
      for (const wl of wrapText(sanitizeText(line), bodyW)) {
        wrappedBody.push(wl);
      }
    }
    const maxBodyRows = Math.max(2, H - 12);
    const visibleBody = wrappedBody.slice(0, maxBodyRows);
    const mH = Math.min(H - 4, 8 + Math.max(1, visibleBody.length));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));

    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);

    const titleLeft = `${FG_TEAL}${BOLD}? ${fitPlain(state.modal.title, mInner - 16)}`;
    const titleRight = `${FG_DIM}esc cancel`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 10);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);

    visibleBody.forEach((line, i) => {
      putAt(my + 3 + i, mx + 3, `${BG_MODAL}${FG_TEXT}${fitPlain(line, bodyW)}`);
    });

    const inputShown = fitPlain(state.modal.input, Math.max(8, bodyW - 4));
    putAt(my + mH - 4, mx + 3, `${BG_MODAL}${FG_TEAL}→ ${FG_TEXT}${inputShown}${BG_SEL} ${BG_MODAL}`);
    putAt(my + mH - 2, mx + 3, `${BG_MODAL}${FG_TEXT}enter ${FG_DIM}submit   ${FG_TEXT}esc ${FG_DIM}cancel`);
  }

  const body = "\x1b[H" + grid.join("\n") + overlays.join("");
  return syncEnabled(env) ? SYNC_BEGIN + body + SYNC_END : body;
}

/* -------------------------- interactive runner -------------------------- */

export async function runStudioTui(
  runtime: Runtime,
  opts: {
    version: string;
    workspace: string;
    initialMessage?: string;
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    approvalUi?: ApprovalUi;
  },
): Promise<number> {
  const stdin = (opts.stdin ?? process.stdin) as NodeJS.ReadStream & {
    isRaw?: boolean;
    setRawMode?: (on: boolean) => void;
  };
  const stdout = (opts.stdout ?? process.stdout) as NodeJS.WriteStream;
  const rt = runtime as Runtime & {
    provider?: import("../contracts").Provider;
    providerName?: string;
    kernelMode?: string | (() => string);
    newSession?: () => unknown;
    setModel?: (m: string) => string;
    connectProvider?: (
      p: string,
      o?: { model?: string; envVar?: string; baseUrl?: string; apiKey?: string },
    ) => { provider: string; model: string };
    setPlanMode?: (on: boolean) => void;
    setPermissionMode?: (mode: string) => void;
    permissionMode?: (() => string) | string;
    contextUsage?: () => { model: string; window: number; estimatedInput: number; maxOutput: number; messages: number; historyLimit: number } | undefined;
    history?: () => readonly { role: string; content?: unknown; text?: string }[];
    sessions?: () => readonly { id: string; title?: string; updatedAt?: string }[];
    searchSessions?: (q: string, limit?: number) => readonly { id: string; title?: string; updatedAt?: string }[];
    switchSession?: (id: string) => unknown;
    deleteSession?: (id: string) => { deleted: boolean; switchedTo?: string };
    forkSession?: () => Promise<{ id: string }>;
    renameSession?: (title: string) => string;
    stagedChanges?: () => readonly { rel?: string; path?: string }[];
    applyPlan?: () => Promise<unknown> | unknown;
    discardPlan?: () => unknown;
    applyStaged?: () => Promise<unknown>;
    discardStaged?: () => void;
    unknownEffects?: () => readonly { effectId: string; tool?: string }[];
    reconcileUnknownEffectsNow?: () => Promise<number>;
    tryReleaseReconcileBlockIfClean?: () => boolean;
    reconcileBlockLatch?: () => { latched: boolean; reason?: string };
    /** P0-1 / **994**: kernel-listed MCP oneshot schema refresh. */
    refreshMcp?: (serverId?: string) => Promise<number>;
    readonly kernelClient?: KernelClient;
    config?: {
      mcp?: {
        servers?:
          | ReadonlyArray<{ id: string; command?: string; url?: string; enabled?: boolean; tools?: readonly string[] }>
          | Record<string, { command?: string; url?: string; enabled?: boolean; tools?: readonly string[] }>;
      } & Record<string, unknown>;
    };
  };
  const mcpObj: Record<string, { command?: string; url?: string; enabled?: boolean; tools?: readonly string[] }> = {};
  const rawMcpServers = rt.config?.mcp?.servers;
  if (Array.isArray(rawMcpServers)) {
    for (const srv of rawMcpServers) {
      if (srv && typeof srv.id === "string" && srv.id) {
        mcpObj[srv.id] = srv;
      }
    }
  } else if (rawMcpServers && typeof rawMcpServers === "object") {
    Object.assign(mcpObj, rawMcpServers);
  } else if (rt.config?.mcp && typeof rt.config.mcp === "object") {
    for (const [k, v] of Object.entries(rt.config.mcp)) {
      if (k !== "servers" && k !== "rejected" && v && typeof v === "object") {
        mcpObj[k] = v as { command?: string; url?: string; enabled?: boolean; tools?: readonly string[] };
      }
    }
  }
  const promptStash = createPromptStash();
  const leaderMachine = createLeaderKeybindMachine();

  const readLiveKernelMode = (fallback: string): string => {
    const km: unknown = rt.kernelMode;
    const raw = typeof km === "function" ? (km as () => unknown)() : km;
    return typeof raw === "string" && raw !== "" ? raw : fallback;
  };

  const state: StudioState = {
    version: opts.version,
    workspace: opts.workspace,
    branch: readGitBranch(opts.workspace),
    kernelMode: readLiveKernelMode("trusted"),
    mcpCount: Object.keys(mcpObj).length,
    planMode: false,
    model: runtime.model,
    provider: rt.providerName ?? "unknown",
    effort: currentReasoningEffort(),
    input: "",
    busy: false,
    spinnerTick: 0,
    busyLabel: "Composing…",
    scrollOffset: 0,
    messages: [],
    slashIndex: 0,
    modal: { kind: "none" },
  };

  const paint = (): void => {
    state.kernelMode = readLiveKernelMode(state.kernelMode);
    const liveMode = typeof rt.permissionMode === "function" ? rt.permissionMode() : rt.permissionMode;
    if (typeof liveMode === "string" && liveMode !== "") state.permissionMode = liveMode;
    const cols = stdout.columns || 120;
    const rows = stdout.rows || 36;
    const frame = renderStudioFrame(state, cols, rows);
    const useSync = syncEnabled();
    stdout.write(!useSync || frame.startsWith(SYNC_BEGIN) ? frame : `${SYNC_BEGIN}${frame}${SYNC_END}`);
  };

  let pendingApproval: { resolve: (answer: KeyAnswer) => void } | undefined;
  let pendingQuestion: { resolve: (answer: string) => void } | undefined;
  let clarifyBuffer = "";

  const resolvePendingApproval = (answer: KeyAnswer): void => {
    const pending = pendingApproval;
    pendingApproval = undefined;
    if (state.modal.kind === "approval") {
      state.modal = { kind: "none" };
    }
    paint();
    pending?.resolve(answer);
  };

  const resolvePendingQuestion = (answer: string): void => {
    const pending = pendingQuestion;
    pendingQuestion = undefined;
    if (state.modal.kind === "question") {
      state.modal = { kind: "none" };
    }
    paint();
    pending?.resolve(answer);
  };

  const openApprovalModal = (lines: string[], canAlways = true): Promise<KeyAnswer> =>
    new Promise<KeyAnswer>((resolveAnswer) => {
      if (pendingApproval) {
        pendingApproval.resolve("n");
      }
      pendingApproval = { resolve: resolveAnswer };
      state.modal = {
        kind: "approval",
        title: "Approve Tool Action",
        lines: lines.length > 0 ? lines : ["Approve requested tool action?"],
        canAlways,
      };
      paint();
    });

  const openQuestionModal = (lines: string[], signal?: AbortSignal): Promise<string> =>
    new Promise<string>((resolveAnswer) => {
      if (pendingQuestion) {
        pendingQuestion.resolve("");
      }
      if (signal?.aborted) {
        resolveAnswer("");
        return;
      }
      const onAbort = (): void => resolvePendingQuestion("");
      signal?.addEventListener("abort", onAbort, { once: true });
      pendingQuestion = {
        resolve: (ans: string) => {
          signal?.removeEventListener("abort", onAbort);
          resolveAnswer(ans);
        },
      };
      state.modal = {
        kind: "question",
        title: "Clarification Requested",
        lines: lines.length > 0 ? lines : ["Enter your response:"],
        input: "",
      };
      paint();
    });

  const approvalUi = opts.approvalUi ?? createApprovalUi(true);
  approvalUi.interactive = true;
  approvalUi.runtime = runtime;
  approvalUi.renderer = createRenderer({
    wrap: false,
    out: (chunk: string) => {
      clarifyBuffer += chunk;
    },
  });
  approvalUi.askKey = (prompt: ApprovalKeyPrompt): Promise<KeyAnswer> => {
    const rawLines: readonly string[] = Array.isArray(prompt)
      ? prompt
      : (prompt as { lines: readonly string[] }).lines;
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const raw of rawLines) {
      const stripped = sanitizeText(strip(raw))
        .replace(/^[╭╮╰╯┌┐└┘│─┌├┤┬┴┼]+\s*/u, "")
        .replace(/\s*[╭╮╰╯┌┐└┘│─]+$/u, "")
        .replace(/^\s*│\s*/u, "")
        .replace(/\s*│\s*$/u, "")
        .trim();
      if (stripped === "" || /^[─╭╮╰╯┌┐└┘\s]+$/u.test(stripped)) continue;
      if (/\by\s+yes\b.*\bn\s+no\b/i.test(stripped)) continue;
      if (seen.has(stripped)) continue;
      seen.add(stripped);
      clean.push(stripped);
    }
    return openApprovalModal(clean, true);
  };
  approvalUi.ask = async (question: string, askOpts?: { signal?: AbortSignal }): Promise<string> => {
    const buffered = clarifyBuffer;
    clarifyBuffer = "";
    const fromBuffer = buffered
      .split(/\r?\n/)
      .map((l) => sanitizeText(strip(l)).replace(/^[┌┐└┘│─\s]+|[┌┐└┘│─\s]+$/g, "").trim())
      .filter((l) => l !== "" && l !== "Clarification Requested");
    const lines =
      fromBuffer.length > 0
        ? fromBuffer
        : [sanitizeText(strip(question)).trim() || "Enter your response:"];
    return openQuestionModal(lines, askOpts?.signal);
  };
  installApprovalHandler(approvalUi);
  installAskUserHandler(approvalUi);

  const openModelModal = (): void => {
    const prefs = loadModelPreferences();
    state.modal = { kind: "model", query: "", index: 0, favorites: new Set(prefs.favorites), recent: prefs.recent };
    paint();
  };

  const openConnectModal = (query = ""): void => {
    state.modal = { kind: "connect", query, index: 0 };
    paint();
  };

  const openPickerModal = (
    title: string,
    items: readonly StudioPickerItem[],
    onPick: (item: StudioPickerItem) => void,
    subtitle?: string,
    hooks?: { onHighlight?: (item: StudioPickerItem) => void; onCancel?: () => void },
  ): void => {
    const activeIdx = Math.max(
      0,
      items.findIndex((x) => x.active),
    );
    state.modal = {
      kind: "picker",
      title,
      subtitle,
      query: "",
      index: activeIdx,
      items,
      onPick,
      ...(hooks?.onHighlight ? { onHighlight: hooks.onHighlight } : {}),
      ...(hooks?.onCancel ? { onCancel: hooks.onCancel } : {}),
    };
    paint();
  };

  const startOAuthConnect = (provider: ConnectProviderOption, method: ProviderConnectMethod): void => {
    if (!method.ready || !method.oauthEntry) {
      state.messages.push({
        role: "notice",
        text: method.setupHint ?? `OAuth not configured for ${provider.name}`,
      });
      state.modal = { kind: "none" };
      paint();
      return;
    }
    const abort = new AbortController();
    const pending: OAuthPendingState = {
      provider,
      method,
      status: method.kind === "device" ? "Requesting device code…" : "Opening browser for OAuth sign-in…",
      abort,
    };
    state.modal = { kind: "connect", query: "", index: 0, oauthPending: pending };
    paint();

    const spinTimer = setInterval(() => {
      state.spinnerTick += 1;
      paint();
    }, 120);
    (spinTimer as { unref?: () => void }).unref?.();

    const run = async (): Promise<void> => {
      try {
        if (method.kind === "device" && method.oauthEntry!.oauth.deviceAuthorizationUrl) {
          await runDeviceCodeLogin(
            method.oauthEntry as Parameters<typeof runDeviceCodeLogin>[0],
            {
              signal: abort.signal,
              ...(rt.kernelClient ? { kernel: rt.kernelClient } : {}),
              onPrompt: ({ uri, userCode }) => {
                pending.url = uri;
                pending.userCode = userCode;
                pending.status = "Authorize in browser, waiting for confirmation…";
                if (uri) openUrlInBrowser(uri);
                paint();
              },
            },
          );
        } else {
          await runPkceLogin(method.oauthEntry!, undefined, {
            signal: abort.signal,
            ...(rt.kernelClient ? { kernel: rt.kernelClient } : {}),
            onAuthorizeUrl: ({ url }) => {
              pending.url = url;
              pending.status = "Waiting for browser OAuth callback…";
              openUrlInBrowser(url);
              paint();
            },
          });
        }
        if (abort.signal.aborted) return;
        if (rt.connectProvider) {
          const live = rt.connectProvider(provider.id, { model: provider.defaultModel, envVar: provider.envVar });
          state.provider = live.provider;
          state.model = live.model;
        }
        state.messages.push({ role: "notice", text: `connected ${provider.name} via OAuth · model → ${state.model}` });
        state.modal = { kind: "none" };
        paint();
      } catch (err) {
        if (abort.signal.aborted) return;
        pending.error = err instanceof Error ? err.message : String(err);
        pending.status = "Authorization failed";
        paint();
      } finally {
        clearInterval(spinTimer);
      }
    };
    void run();
  };

  const runPromptTurn = async (text: string): Promise<void> => {
    state.messages.push({ role: "user", text });
    const assistantMsg: StudioMessage = { role: "assistant", text: "" };
    state.messages.push(assistantMsg);
    state.busy = true;
    state.busyLabel = "Composing…";
    state.scrollOffset = 0;
    paint();

    const spinTimer = setInterval(() => {
      state.spinnerTick += 1;
      paint();
    }, 90);
    (spinTimer as { unref?: () => void }).unref?.();

    try {
      const res = await runtime.send(text, {
        onEvent: (ev) => {
          const e = ev as { type: string; text?: string; name?: string; status?: string; message?: string };
          if (e.type === "assistant.delta" && typeof e.text === "string") {
            assistantMsg.text += e.text;
            paint();
          } else if (e.type === "assistant.done") {
            if (assistantMsg.text === "" && typeof e.text === "string" && e.text.trim() !== "") {
              assistantMsg.text = e.text;
            }
            state.busyLabel = "Composing…";
            paint();
          } else if (e.type === "tool.card") {
            const toolName = e.name ?? "tool";
            if (toolName === "agent") {
              state.busyLabel = !e.status || e.status === "running"
                ? "Running subagent…"
                : e.status === "ok"
                  ? "✓ Done"
                  : `Subagent (${e.status})`;
            } else {
              state.busyLabel = !e.status || e.status === "running"
                ? `Running ${toolName}…`
                : `${toolName} (${e.status})`;
            }
            paint();
          } else if (e.type === "error") {
            assistantMsg.text += `\n[error] ${e.message ?? "unknown error"}`;
            paint();
          }
        },
      });
      if (assistantMsg.text === "" && res.text) {
        assistantMsg.text = res.text;
      }
    } catch (err) {
      assistantMsg.text += `\n[error] ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      clearInterval(spinTimer);
      state.busy = false;
      paint();
    }
  };

  return new Promise<number>((resolve) => {
    const wasRaw = stdin.isRaw === true;
    let done = false;
    const esc = new EscapeWriter({
      hooks: {
        write: (chunk) => {
          stdout.write(chunk);
        },
      },
    });

    const onSigInt = (): void => exit(130);
    const onSigTerm = (): void => exit(143);
    const onSigHup = (): void => exit(129);
    const onStdoutError = (err: NodeJS.ErrnoException): void => {
      if (err?.code === "EPIPE" || err?.code === "EIO") {
        exit(0);
      }
    };
    const restoreTerminal = (): void => {
      try {
        stdin.setRawMode?.(wasRaw);
      } catch {
        /* ignore */
      }
      try {
        if (syncEnabled()) stdout.write(SYNC_END);
      } catch {
        /* ignore */
      }
      try {
        esc.restore();
      } catch {
        /* ignore */
      }
    };
    const onUncaughtException = (err: Error): void => {
      process.removeListener("uncaughtException", onUncaughtException);
      restoreTerminal();
      if (process.listenerCount("uncaughtException") === 0) {
        throw err;
      }
    };
    const onProcessExit = (): void => {
      if (!done) {
        done = true;
        restoreTerminal();
      }
    };

    const exit = (code: number): void => {
      if (done) return;
      done = true;
      if (pendingApproval) {
        const pending = pendingApproval;
        pendingApproval = undefined;
        pending.resolve("n");
      }
      if (pendingQuestion) {
        const pending = pendingQuestion;
        pendingQuestion = undefined;
        pending.resolve("");
      }
      process.removeListener("SIGINT", onSigInt);
      process.removeListener("SIGTERM", onSigTerm);
      process.removeListener("SIGHUP", onSigHup);
      process.removeListener("uncaughtException", onUncaughtException);
      process.removeListener("exit", onProcessExit);
      stdout.removeListener?.("error", onStdoutError);
      stdin.removeListener("keypress", onKey);
      stdin.removeListener("data", onMouseData);
      stdout.removeListener("resize", paint);
      stdout.write("\x1b[?1006l\x1b[?1000l");
      restoreTerminal();
      resolve(code);
    };

    const executeSlash = (raw: string): void => {
      const parts = raw.trim().split(/\s+/);
      const verb = (parts[0] ?? "").toLowerCase();
      const arg = parts.slice(1).join(" ").trim();
      if (verb === "/exit" || verb === "/quit") return exit(0);
      if (verb === "/clear" || verb === "/new") {
        if (typeof rt.newSession === "function") {
          try {
            rt.newSession();
          } catch {
            /* best-effort session reset */
          }
        }
        state.messages = [];
        state.scrollOffset = 0;
        paint();
        return;
      }
      if (verb === "/model" || verb === "/models") {
        if (arg) {
          rt.setModel?.(arg);
          state.model = runtime.model;
          state.provider = rt.providerName ?? state.provider;
          state.messages.push({ role: "notice", text: `model → ${state.model} (${state.provider})` });
          paint();
        } else {
          openModelModal();
        }
        return;
      }
      if (verb === "/connect" || verb === "/login" || verb === "/auth") {
        openConnectModal(arg);
        return;
      }
      if (verb === "/effort" || verb === "/variant") {
        const levels: ReasoningEffort[] = ["low", "medium", "high", "max"];
        const requested = arg.toLowerCase() as ReasoningEffort;
        if (arg && levels.includes(requested)) {
          const next = applyReasoningEffort(requested);
          state.effort = next;
          state.messages.push({ role: "notice", text: `reasoning effort → ${next}` });
          paint();
          return;
        }
        openPickerModal(
          "Reasoning Effort",
          levels.map((lvl) => ({
            id: lvl,
            label: lvl,
            detail:
              lvl === "low"
                ? "fastest, minimal thinking"
                : lvl === "medium"
                  ? "balanced speed & depth"
                  : lvl === "high"
                    ? "deep reasoning"
                    : "maximum thinking budget",
            active: state.effort === lvl,
          })),
          (picked) => {
            const next = applyReasoningEffort(picked.id as ReasoningEffort);
            state.effort = next;
            state.messages.push({ role: "notice", text: `reasoning effort → ${next}` });
          },
          "Select thinking depth for reasoning-capable models",
        );
        return;
      }
      if (verb === "/plan") {
        state.planMode = arg === "on" ? true : arg === "off" ? false : !state.planMode;
        rt.setPlanMode?.(state.planMode);
        state.messages.push({ role: "notice", text: `mode → ${state.planMode ? "PLAN" : "BUILD"}` });
        paint();
        return;
      }
      if (verb === "/mode") {
        if (!arg) {
          const curMode =
            typeof rt.permissionMode === "function"
              ? rt.permissionMode()
              : (rt.permissionMode ?? (state.planMode ? "plan" : "default"));
          const modeOpts: Array<{ id: string; detail: string }> = [
            { id: "default", detail: "ask before risky edits or shell commands" },
            { id: "plan", detail: "read-only planning, stage diffs before applying" },
            { id: "accept-edits", detail: "auto-approve file edits, ask for shell" },
            { id: "full-auto", detail: "auto-approve workspace edits & safe commands" },
            { id: "read-only", detail: "strictly read-only, block all writes" },
            { id: "bypass-permissions", detail: "skip interactive prompts (guarded)" },
          ];
          openPickerModal(
            "Permission Mode",
            modeOpts.map((o) => ({ id: o.id, label: o.id, detail: o.detail, active: curMode === o.id })),
            (picked) => {
              const parsed = parsePermissionMode(picked.id);
              if (parsed) {
                rt.setPermissionMode?.(parsed);
                state.planMode = parsed === "plan";
                state.messages.push({ role: "notice", text: `permission mode → ${parsed}` });
              }
            },
          );
          return;
        }
        const parsed = parsePermissionMode(arg);
        if (!parsed) {
          state.messages.push({
            role: "notice",
            text: `unknown permission mode "${arg}" — use default|plan|accept-edits|full-auto|read-only|bypass-permissions`,
          });
        } else {
          rt.setPermissionMode?.(parsed);
          state.planMode = parsed === "plan";
          state.messages.push({ role: "notice", text: `permission mode → ${parsed}` });
        }
        paint();
        return;
      }
      if (verb === "/theme" || verb === "/themes") {
        const themes = listStudioThemes({ workspace: state.workspace });
        if (arg) {
          const requested = arg.toLowerCase();
          if (setActiveStudioTheme(requested, { workspace: state.workspace })) {
            if (requested === "dark" || requested === "light" || requested === "auto" || requested === "mono") {
              void persistThemeMode(requested as ThemeMode).catch(() => {});
            }
            state.messages.push({ role: "notice", text: `theme → ${requested}` });
          } else {
            state.messages.push({ role: "notice", text: `unknown theme "${arg}" — run /theme to browse ${themes.length} themes` });
          }
          paint();
          return;
        }
        const prevTheme = activeStudioThemeId();
        openPickerModal(
          `Theme (${themes.length})`,
          themes.map((t) => ({
            id: t.id,
            label: t.name,
            detail: t.detail,
            active: prevTheme === t.id,
          })),
          (picked) => {
            setActiveStudioTheme(picked.id, { workspace: state.workspace });
            if (picked.id === "dark" || picked.id === "light" || picked.id === "auto" || picked.id === "mono") {
              void persistThemeMode(picked.id as ThemeMode).catch(() => {});
            }
            state.messages.push({ role: "notice", text: `theme → ${picked.label} (${picked.id})` });
          },
          "Arrow to live-preview · Enter to apply · Esc to revert",
          {
            onHighlight: (item) => {
              setActiveStudioTheme(item.id, { workspace: state.workspace });
            },
            onCancel: () => {
              setActiveStudioTheme(prevTheme, { workspace: state.workspace });
            },
          },
        );
        return;
      }
      if (verb === "/agent") {
        if (!arg) {
          const curProf = currentAgentProfile();
          const profiles = [
            { id: "default", detail: "balanced coding & tool execution" },
            { id: "explore", detail: "fast read-only codebase exploration" },
            { id: "plan", detail: "architectural planning (enables Plan mode)" },
            { id: "review", detail: "focused code & security review" },
            { id: "never", detail: "disable autonomous subagent delegation" },
          ];
          openPickerModal(
            "Agent Profile",
            profiles.map((p) => ({ id: p.id, label: p.id, detail: p.detail, active: curProf === p.id })),
            (picked) => {
              const prof = parseAgentProfile(picked.id);
              if (prof) {
                applyAgentProfile(prof);
                if (prof === "plan") {
                  state.planMode = true;
                  rt.setPlanMode?.(true);
                }
                state.messages.push({ role: "notice", text: `agent profile → ${prof}` });
              }
            },
          );
          return;
        }
        const prof = parseAgentProfile(arg);
        if (!prof) {
          state.messages.push({ role: "notice", text: `unknown agent profile "${arg}" — use default|explore|plan|review|never` });
        } else {
          applyAgentProfile(prof);
          if (prof === "plan") {
            state.planMode = true;
            rt.setPlanMode?.(true);
          }
          state.messages.push({ role: "notice", text: `agent profile → ${prof}` });
        }
        paint();
        return;
      }
      if (verb === "/config" || verb === "/settings") {
        const summary = formatConfigSummary({
          provider: state.provider,
          model: state.model,
          effort: state.effort,
          theme: themeMode(),
          agentProfile: currentAgentProfile(),
          effectHostMode: effectHostKernelMode(),
          workspace: state.workspace,
          configPath: "~/.config/horizon/config.json",
          mcpCount: state.mcpCount,
        });
        if (arg === "show" || verb === "/settings") {
          state.messages.push({ role: "notice", text: summary });
          paint();
          return;
        }
        const kr = osKeyringStatus();
        openPickerModal(
          "Configuration",
          [
            { id: "theme", label: "Theme", detail: activeStudioThemeId() },
            { id: "model", label: "Model", detail: `${state.model} (${state.provider})` },
            { id: "effort", label: "Reasoning Effort", detail: state.effort },
            { id: "mode", label: "Permission Mode", detail: state.planMode ? "plan" : "default" },
            { id: "agent", label: "Agent Profile", detail: currentAgentProfile() },
            { id: "vim", label: "Composer Vim Mode", detail: state.vim?.enabled ? `on (${state.vim.mode})` : "off", active: Boolean(state.vim?.enabled) },
            { id: "keyring", label: "OS Keyring Backend", detail: `${kr.backend} (${kr.active ? "active" : "fallback"})` },
            { id: "import", label: "Import External Configs", detail: "Claude Code / Codex / OpenCode" },
            { id: "dump", label: "Print Full Summary", detail: "~/.config/horizon/config.json" },
          ],
          (picked) => {
            if (picked.id === "theme") executeSlash("/theme");
            else if (picked.id === "model") executeSlash("/model");
            else if (picked.id === "effort") executeSlash("/effort");
            else if (picked.id === "mode") executeSlash("/mode");
            else if (picked.id === "agent") executeSlash("/agent");
            else if (picked.id === "vim") executeSlash("/vim");
            else if (picked.id === "import") executeSlash("/import");
            else if (picked.id === "keyring") {
              state.messages.push({ role: "notice", text: `OS keyring: ${kr.backend} · ${kr.active ? "active" : "fallback (SQLite 0600)"}` });
            } else {
              state.messages.push({ role: "notice", text: summary });
            }
          },
          `workspace ${shortWorkspace(state.workspace, state.branch)}`,
        );
        return;
      }
      if (verb === "/vim") {
        const nextEnabled = arg === "on" ? true : arg === "off" ? false : !state.vim?.enabled;
        state.vim = createVimComposerState(nextEnabled);
        state.vim.cursor = state.input.length;
        state.messages.push({
          role: "notice",
          text: nextEnabled ? "Vim mode → ON (Esc for NORMAL, i/a/A/I for INSERT)" : "Vim mode → OFF",
        });
        paint();
        return;
      }
      if (verb === "/diff") {
        const staged = rt.stagedChanges?.() ?? [];
        const files = collectWorkspaceDiff(state.workspace, staged);
        state.modal = { kind: "diff", files, fileIndex: 0, hunkScroll: 0 };
        paint();
        return;
      }
      if (verb === "/timeline") {
        const entries = buildTimelineEntries(state.messages);
        state.modal = { kind: "timeline", entries, index: Math.max(0, entries.length - 1) };
        paint();
        return;
      }
      if (verb === "/find") {
        state.modal = { kind: "find", query: arg, index: 0 };
        paint();
        return;
      }
      if (verb === "/import") {
        const items = discoverExternalAgentItems(state.workspace);
        const selected = new Set<number>(items.map((_, i) => i));
        state.modal = { kind: "import", items, selected, index: 0 };
        paint();
        return;
      }
      if (verb === "/status") {
        state.kernelMode = readLiveKernelMode(state.kernelMode);
        const latch = rt.reconcileBlockLatch?.();
        const unk = rt.unknownEffects?.()?.length ?? 0;
        const latchStr = latch?.latched ? `LATCHED (${latch.reason ?? "reconcile"})` : "clean";
        state.messages.push({
          role: "notice",
          text: `session ${runtime.sessionId.slice(0, 8)} · ${state.model} (${state.provider}) · ${state.planMode ? "PLAN" : "BUILD"} · effort ${state.effort} · agent ${currentAgentProfile()} · kernel ${state.kernelMode} · reconcile ${latchStr} · unknown ${unk}`,
        });
        paint();
        return;
      }
      if (verb === "/whats-new" || verb === "/changelog") {
        const version = state.version || "0.1.0";
        const decision = decideReleaseHighlights({
          version,
          count: RELEASE_HIGHLIGHTS.length,
          hasHistory: true,
        });
        state.messages.push({
          role: "notice",
          text:
            decision === "show" || RELEASE_HIGHLIGHTS.length > 0
              ? formatReleaseHighlights(version)
              : `HorizonCode ${version} — no release highlights available.`,
        });
        paint();
        return;
      }
      if (verb === "/away" || verb === "/recap") {
        const cached = getLastCacheSafeParams(runtime.sessionId);
        const activeProvider = rt.provider;
        if (!cached || !activeProvider) {
          state.messages.push({
            role: "notice",
            text: !cached
              ? "No warmed session prefix available yet for an away recap — send at least one turn first."
              : "Away recap requires an active provider handle on this runtime.",
          });
          paint();
          return;
        }
        state.messages.push({ role: "notice", text: "Generating away recap from cached session prefix..." });
        paint();
        void generateAwaySummary(activeProvider, cached, { idleMs: 1, minIdleMs: 0 })
          .then((res) => {
            state.messages.push({
              role: "notice",
              text: res.generated
                ? `Where you left off:\n${res.summary}`
                : `Away recap skipped (${res.skippedReason ?? "unavailable"}).`,
            });
            paint();
          })
          .catch((err) => {
            state.messages.push({
              role: "notice",
              text: `Away recap failed: ${err instanceof Error ? err.message : String(err)}`,
            });
            paint();
          });
        return;
      }
      if (verb === "/mcp") {
        const entries = Object.entries(mcpObj);
        // P0-1 / **994**: oneshot kernel-listed schema refresh (no ambient Bun).
        if (arg === "refresh" || arg.startsWith("refresh ")) {
          const target = arg === "refresh" ? undefined : arg.slice("refresh ".length).trim() || undefined;
          if (rt.refreshMcp === undefined) {
            state.messages.push({ role: "notice", text: "MCP refresh not supported by this runtime" });
          } else {
            void rt
              .refreshMcp(target)
              .then((n) => {
                state.messages.push({
                  role: "notice",
                  text:
                    n > 0
                      ? `MCP kernel-listed refresh: ${n} server(s) re-listed (oneshot snapshot; list_changed polled on invoke; push not live)`
                      : "MCP kernel-listed refresh: no kernel-listed servers refreshed",
                });
                paint();
              })
              .catch((err) => {
                state.messages.push({
                  role: "notice",
                  text: `MCP refresh failed: ${err instanceof Error ? err.message : String(err)}`,
                });
                paint();
              });
            return;
          }
          paint();
          return;
        }
        if (arg && mcpObj[arg]) {
          mcpObj[arg]!.enabled = mcpObj[arg]!.enabled === false;
          state.messages.push({ role: "notice", text: `MCP ${arg} → ${mcpObj[arg]!.enabled ? "on" : "off"}` });
        } else if (entries.length === 0) {
          state.messages.push({ role: "notice", text: "no MCP servers configured" });
        } else {
          state.messages.push({
            role: "notice",
            text: `MCP (${entries.length}): ${entries.map(([k, v]) => `${k} [${v?.enabled === false ? "off" : "on"}]`).join(", ")} (toggle with /mcp <name>; re-list kernel-listed via /mcp refresh)`,
          });
        }
        paint();
        return;
      }
      const hydrateMessagesFromRuntime = (banner?: string): void => {
        const next: StudioMessage[] = [];
        const hist = typeof rt.history === "function" ? rt.history() : [];
        for (const row of hist) {
          const r = row.role;
          if (r !== "user" && r !== "assistant") continue;
          const rawContent = row.content ?? row.text ?? "";
          const text = typeof rawContent === "string"
            ? rawContent
            : Array.isArray(rawContent)
              ? rawContent.map((c) => (typeof c === "object" && c && "text" in c ? String((c as { text?: unknown }).text ?? "") : "")).join("")
              : String(rawContent);
          if (text.trim() !== "") next.push({ role: r, text });
        }
        if (banner) next.push({ role: "notice", text: banner });
        state.messages = next;
        state.scrollOffset = 0;
      };
      if (verb === "/sessions" || verb === "/session") {
        if (/^delete\s+\S+/i.test(arg.trim())) {
          const target = arg.trim().replace(/^delete\s+/i, "").trim();
          if (typeof rt.deleteSession === "function") {
            try {
              const out = rt.deleteSession(target);
              if (out.deleted && out.switchedTo) {
                hydrateMessagesFromRuntime(`deleted session ${target} (switched → ${out.switchedTo.slice(0, 8)})`);
              } else {
                state.messages.push({
                  role: "notice",
                  text: out.deleted ? `deleted session ${target}` : `no session matched ${target}`,
                });
              }
            } catch (err) {
              state.messages.push({ role: "notice", text: err instanceof Error ? err.message : String(err) });
            }
          } else {
            state.messages.push({ role: "notice", text: "deleteSession not supported by this runtime" });
          }
          paint();
          return;
        }
        const all = rt.searchSessions ? rt.searchSessions(arg, 25) : rt.sessions ? rt.sessions() : [];
        const sorted = sortSessionsWithPins(all, loadSessionPreferences().pinned);
        if (arg && sorted.some((s) => s.id === arg || s.id.startsWith(arg))) {
          const hit = sorted.find((s) => s.id === arg || s.id.startsWith(arg))!;
          if (rt.switchSession) {
            rt.switchSession(hit.id);
            hydrateMessagesFromRuntime(`switched session → ${hit.id.slice(0, 8)} (${hit.title ?? "untitled"})`);
          }
        } else if (sorted.length === 0) {
          state.messages.push({ role: "notice", text: "no saved sessions" });
        } else if (!arg && rt.switchSession) {
          openPickerModal(
            "Sessions",
            sorted.slice(0, 25).map((s) => ({
              id: s.id,
              label: s.title ?? "(untitled)",
              detail: s.id.slice(0, 8),
              active: s.id === runtime.sessionId,
            })),
            (picked) => {
              rt.switchSession?.(picked.id);
              hydrateMessagesFromRuntime(`switched session → ${picked.id.slice(0, 8)} (${picked.label})`);
            },
            `${sorted.length} saved session${sorted.length === 1 ? "" : "s"} · /sessions delete <id> to remove`,
          );
          return;
        } else {
          const lines = sorted.slice(0, 10).map((s) => `  ${s.id === runtime.sessionId ? "●" : " "} ${s.id.slice(0, 8)}  ${s.title ?? "(untitled)"}`);
          state.messages.push({ role: "notice", text: `sessions (${sorted.length}, switch via /sessions <id>):\n${lines.join("\n")}` });
        }
        paint();
        return;
      }
      if (verb === "/fork") {
        if (rt.forkSession && rt.switchSession) {
          void rt
            .forkSession()
            .then((child) => {
              rt.switchSession?.(child.id);
              state.messages.push({ role: "notice", text: `forked session → ${child.id.slice(0, 8)}` });
              paint();
            })
            .catch((err) => {
              state.messages.push({
                role: "notice",
                text: `fork failed: ${err instanceof Error ? err.message : String(err)}`,
              });
              paint();
            });
        } else {
          state.messages.push({ role: "notice", text: "fork not supported by this runtime" });
          paint();
        }
        return;
      }
      if (verb === "/rename") {
        if (!arg) {
          state.messages.push({ role: "notice", text: "usage: /rename <title>" });
        } else if (rt.renameSession) {
          const title = rt.renameSession(arg);
          state.messages.push({ role: "notice", text: `session renamed → ${title}` });
        }
        paint();
        return;
      }
      if (verb === "/changes") {
        const staged = rt.stagedChanges?.() ?? [];
        state.messages.push({
          role: "notice",
          text:
            staged.length === 0
              ? "no staged plan changes"
              : `staged (${staged.length}): ${staged.map((c) => c.rel ?? c.path ?? "(unknown)").join(", ")}`,
        });
        paint();
        return;
      }
      if (verb === "/apply") {
        const applyFn = rt.applyPlan ?? rt.applyStaged;
        if (applyFn) {
          void Promise.resolve(applyFn.call(rt))
            .then(() => {
              state.messages.push({ role: "notice", text: "applied staged changes" });
              paint();
            })
            .catch((err) => {
              state.messages.push({
                role: "notice",
                text: `apply failed: ${err instanceof Error ? err.message : String(err)}`,
              });
              paint();
            });
        } else {
          state.messages.push({ role: "notice", text: "no staged changes to apply" });
          paint();
        }
        return;
      }
      if (verb === "/discard") {
        const discardFn = rt.discardPlan ?? rt.discardStaged;
        if (discardFn) {
          discardFn.call(rt);
          state.messages.push({ role: "notice", text: "discarded staged changes" });
        } else {
          state.messages.push({ role: "notice", text: "no staged changes to discard" });
        }
        paint();
        return;
      }
      if (verb === "/context" || verb === "/stats" || verb === "/tokens") {
        const u = rt.contextUsage?.();
        if (u) {
          const pct = u.window > 0 ? Math.round((u.estimatedInput / u.window) * 100) : 0;
          state.messages.push({
            role: "notice",
            text: `context · ${u.model} · ${u.estimatedInput}/${u.window} tok (${pct}%) · maxOut ${u.maxOutput} · ${u.messages} msgs`,
          });
        } else {
          state.messages.push({ role: "notice", text: `messages in view: ${state.messages.length} · model ${state.model}` });
        }
        paint();
        return;
      }
      if (verb === "/unknown" || verb === "/reconcile") {
        if (rt.reconcileUnknownEffectsNow) {
          void rt
            .reconcileUnknownEffectsNow()
            .then((remaining) => {
              const released = rt.tryReleaseReconcileBlockIfClean?.() ?? false;
              state.messages.push({
                role: "notice",
                text: `reconcile complete · open UNKNOWN: ${remaining}${released ? " · latch released" : ""}`,
              });
              paint();
            })
            .catch((err) => {
              state.messages.push({
                role: "notice",
                text: `reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
              });
              paint();
            });
        } else {
          const unk = rt.unknownEffects?.()?.length ?? 0;
          state.messages.push({ role: "notice", text: `open UNKNOWN effects: ${unk}` });
          paint();
        }
        return;
      }
      if (verb === "/copy") {
        const last = [...state.messages].reverse().find((m) => m.role === "assistant" && m.text.trim() !== "");
        if (!last) {
          state.messages.push({ role: "notice", text: "nothing to copy yet" });
        } else {
          const res = copyText(last.text, (chunk) => stdout.write(chunk));
          state.messages.push({ role: "notice", text: formatCopyNotice(res, last.text.length) });
        }
        paint();
        return;
      }
      if (verb === "/stash") {
        if (!arg || arg === "list") {
          const items = promptStash.list();
          state.messages.push({
            role: "notice",
            text: items.length === 0 ? "prompt stash is empty" : `stash (${items.length}): ${items.map((x, i) => `[${i + 1}] ${x.text.slice(0, 40)}`).join(" · ")}`,
          });
        } else if (arg === "pop") {
          const popped = promptStash.pop();
          if (popped) state.input = popped.text;
          state.messages.push({ role: "notice", text: popped ? "restored stashed prompt into input" : "prompt stash is empty" });
        } else if (arg === "clear") {
          state.messages.push({ role: "notice", text: `cleared ${promptStash.clear()} stashed prompt(s)` });
        } else {
          const saved = promptStash.push(arg);
          state.messages.push({ role: "notice", text: `stashed prompt #${saved.id}` });
        }
        paint();
        return;
      }
      if (verb === "/palette" || verb === "/commands") {
        state.input = "/";
        state.slashIndex = 0;
        paint();
        return;
      }
      if (verb === "/autonomy") {
        executeSlash(arg ? `/mode ${arg}` : "/mode");
        return;
      }
      if (verb === "/files") {
        const names = (runtime as { toolNames?: () => readonly string[] }).toolNames?.() ?? [];
        state.messages.push({
          role: "notice",
          text: names.length > 0 ? `active tools (${names.length}): ${names.join(", ")}` : "use /status or hzcode doctor to inspect registered tools",
        });
        paint();
        return;
      }
      if (verb === "/retry") {
        const lastUser = [...state.messages].reverse().find((m) => m.role === "user" && m.text.trim() !== "");
        if (!lastUser) {
          state.messages.push({ role: "notice", text: "nothing to retry yet" });
          paint();
        } else if (!state.busy) {
          void runPromptTurn(lastUser.text);
        }
        return;
      }
      if (verb === "/btw") {
        if (!arg) {
          state.messages.push({ role: "notice", text: "usage: /btw <side-question>" });
          paint();
        } else if (!state.busy) {
          void runPromptTurn(`[Side question — answer concisely without derailing prior task]: ${arg}`);
        }
        return;
      }
      if (verb === "/commit") {
        if (!state.busy) {
          void runPromptTurn(arg ? `Review staged changes and create a git commit with message: ${arg}` : "Review staged changes and propose a concise git commit message.");
        }
        return;
      }
      if (verb === "/init") {
        if (!state.busy) {
          void runPromptTurn("Inspect this repository and draft a concise AGENTS.md covering architecture, build/test commands, and conventions.");
        }
        return;
      }
      if (
        verb === "/tasks" ||
        verb === "/think" ||
        verb === "/rewind" ||
        verb === "/export" ||
        verb === "/memory" ||
        verb === "/instructions" ||
        verb === "/focus" ||
        verb === "/skill" ||
        verb === "/notify" ||
        verb === "/image" ||
        verb === "/trust" ||
        verb === "/goal" ||
        verb === "/worktree" ||
        verb === "/snapshot" ||
        verb === "/learn" ||
        verb === "/graph" ||
        verb === "/transcript"
      ) {
        if (verb === "/rewind") {
          executeSlash("/timeline");
          return;
        }
        if (verb === "/transcript") {
          executeSlash("/find");
          return;
        }
        state.messages.push({
          role: "notice",
          text: `${verb}: available via scrollback TUI (hzcode --minimal) or CLI subcommand; run /help for Studio TUI commands`,
        });
        paint();
        return;
      }
      if (verb === "/help" || verb === "/?") {
        state.messages.push({
          role: "notice",
          text: "commands: /connect, /model, /effort, /plan, /mode, /autonomy, /agent, /theme, /sessions, /fork, /rename, /status, /whats-new, /config, /mcp, /files, /context, /changes, /apply, /discard, /reconcile, /copy, /stash, /diff, /timeline, /find, /import, /retry, /btw, /commit, /init, /clear, /exit · shortcuts: Ctrl+P palette, Ctrl+T effort, Shift+Tab plan, Wheel/PgUp/Ctrl+U scroll",
        });
        paint();
        return;
      }
      state.messages.push({ role: "notice", text: `unknown command: ${verb} (type /help or /)` });
      paint();
    };

    const onKey = (_s: string, key: readline.Key | undefined): void => {
      if (!key) return;

      if (key.ctrl && key.name === "c") {
        state.leaderHint = undefined;
        if (state.modal.kind === "approval") {
          resolvePendingApproval("n");
          return;
        }
        if (state.modal.kind === "question") {
          resolvePendingQuestion("");
          return;
        }
        if (state.modal.kind !== "none") {
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (state.busy) {
          try {
            runtime.abort();
          } catch {
            /* ignore */
          }
          return;
        }
        return exit(0);
      }

      if (state.modal.kind === "question") {
        const qm = state.modal;
        if (key.name === "escape") {
          resolvePendingQuestion("");
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          resolvePendingQuestion(qm.input);
          return;
        }
        if (key.name === "backspace") {
          qm.input = qm.input.slice(0, -1);
          paint();
          return;
        }
        if (typeof key.sequence === "string" && key.sequence.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
          qm.input += key.sequence;
          paint();
        }
        return;
      }

      if (state.modal.kind === "approval") {
        const ch = (key.sequence ?? _s ?? "").toLowerCase();
        if (key.name === "y" || ch === "y") {
          resolvePendingApproval("y");
          return;
        }
        if ((key.name === "a" || ch === "a") && state.modal.canAlways) {
          resolvePendingApproval("a");
          return;
        }
        if (key.name === "n" || ch === "n" || key.name === "escape") {
          resolvePendingApproval("n");
          return;
        }
        return;
      }

      if (state.modal.kind === "picker") {
        const pm = state.modal;
        const filtered = getPickerFilteredItems(pm.items, pm.query);
        if (key.name === "escape") {
          const cancelCb = pm.onCancel;
          state.modal = { kind: "none" };
          if (cancelCb) cancelCb();
          paint();
          return;
        }
        if (key.name === "up" || (key.ctrl && key.name === "p")) {
          if (filtered.length > 0) {
            pm.index = (pm.index - 1 + filtered.length) % filtered.length;
            const hi = filtered[pm.index];
            if (hi && pm.onHighlight) pm.onHighlight(hi);
          }
          paint();
          return;
        }
        if (key.name === "down" || (key.ctrl && key.name === "n")) {
          if (filtered.length > 0) {
            pm.index = (pm.index + 1) % filtered.length;
            const hi = filtered[pm.index];
            if (hi && pm.onHighlight) pm.onHighlight(hi);
          }
          paint();
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          const picked = filtered[pm.index];
          const cb = pm.onPick;
          state.modal = { kind: "none" };
          if (picked && cb) cb(picked);
          paint();
          return;
        }
        if (key.name === "backspace") {
          pm.query = pm.query.slice(0, -1);
          pm.index = 0;
          const nextFiltered = getPickerFilteredItems(pm.items, pm.query);
          if (nextFiltered[0] && pm.onHighlight) pm.onHighlight(nextFiltered[0]);
          paint();
          return;
        }
        if (typeof key.sequence === "string" && key.sequence.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
          pm.query += key.sequence;
          pm.index = 0;
          const nextFiltered = getPickerFilteredItems(pm.items, pm.query);
          if (nextFiltered[0] && pm.onHighlight) pm.onHighlight(nextFiltered[0]);
          paint();
        }
        return;
      }

      if (state.modal.kind === "diff") {
        const dm = state.modal;
        if (key.name === "escape" || key.sequence === "q") {
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (key.name === "up") {
          if (dm.files.length > 0) {
            dm.fileIndex = (dm.fileIndex - 1 + dm.files.length) % dm.files.length;
            dm.hunkScroll = 0;
          }
          paint();
          return;
        }
        if (key.name === "down") {
          if (dm.files.length > 0) {
            dm.fileIndex = (dm.fileIndex + 1) % dm.files.length;
            dm.hunkScroll = 0;
          }
          paint();
          return;
        }
        if (key.sequence === "j" || key.name === "pagedown") {
          dm.hunkScroll += key.name === "pagedown" ? 8 : 2;
          paint();
          return;
        }
        if (key.sequence === "k" || key.name === "pageup") {
          dm.hunkScroll = Math.max(0, dm.hunkScroll - (key.name === "pageup" ? 8 : 2));
          paint();
          return;
        }
        return;
      }

      if (state.modal.kind === "timeline") {
        const tm = state.modal;
        if (key.name === "escape") {
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (key.name === "up" && tm.entries.length > 0) {
          tm.index = (tm.index - 1 + tm.entries.length) % tm.entries.length;
          paint();
          return;
        }
        if (key.name === "down" && tm.entries.length > 0) {
          tm.index = (tm.index + 1) % tm.entries.length;
          paint();
          return;
        }
        const picked = tm.entries[tm.index];
        if (picked && (key.name === "return" || key.name === "enter")) {
          const ratio = state.messages.length > 1 ? 1 - picked.messageIndex / state.messages.length : 0;
          const maxScroll = computeMaxScrollOffset(state, stdout.columns || 120, stdout.rows || 36);
          state.scrollOffset = Math.round(maxScroll * ratio);
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (picked && key.sequence === "r") {
          state.messages = state.messages.slice(0, picked.messageIndex + 2);
          state.scrollOffset = 0;
          state.modal = { kind: "none" };
          state.messages.push({
            role: "notice",
            text: `rewound TUI view to turn #${picked.turnNumber} (use /fork to branch runtime history)`,
          });
          paint();
          return;
        }
        if (picked && key.sequence === "f") {
          state.modal = { kind: "none" };
          executeSlash("/fork");
          return;
        }
        return;
      }

      if (state.modal.kind === "find") {
        const fm = state.modal;
        const matches = searchTranscriptMessages(state.messages, fm.query);
        if (key.name === "escape") {
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (key.name === "up" && matches.length > 0) {
          fm.index = (fm.index - 1 + matches.length) % matches.length;
          paint();
          return;
        }
        if (key.name === "down" && matches.length > 0) {
          fm.index = (fm.index + 1) % matches.length;
          paint();
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          const hit = matches[fm.index];
          if (hit) {
            const ratio = state.messages.length > 1 ? 1 - hit.messageIndex / state.messages.length : 0;
            const maxScroll = computeMaxScrollOffset(state, stdout.columns || 120, stdout.rows || 36);
            state.scrollOffset = Math.round(maxScroll * ratio);
          }
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (key.name === "backspace") {
          fm.query = fm.query.slice(0, -1);
          fm.index = 0;
          paint();
          return;
        }
        if (typeof key.sequence === "string" && key.sequence.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
          fm.query += key.sequence;
          fm.index = 0;
          paint();
        }
        return;
      }

      if (state.modal.kind === "import") {
        const im = state.modal;
        if (key.name === "escape") {
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (key.name === "up" && im.items.length > 0) {
          im.index = (im.index - 1 + im.items.length) % im.items.length;
          paint();
          return;
        }
        if (key.name === "down" && im.items.length > 0) {
          im.index = (im.index + 1) % im.items.length;
          paint();
          return;
        }
        if (key.name === "space" || key.sequence === " ") {
          if (im.items.length > 0) {
            if (im.selected.has(im.index)) im.selected.delete(im.index);
            else im.selected.add(im.index);
          }
          paint();
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          const chosen = im.items.filter((_, idx) => im.selected.has(idx));
          state.modal = { kind: "none" };
          if (chosen.length === 0) {
            state.messages.push({ role: "notice", text: "import skipped — no items selected" });
          } else {
            const res = applyExternalAgentMigration(chosen, state.workspace);
            state.messages.push({
              role: "notice",
              text: `imported ${res.imported.length} item(s), skipped ${res.skipped.length}${res.errors.length ? `, errors ${res.errors.length}` : ""}`,
            });
          }
          paint();
          return;
        }
        return;
      }

      if (state.modal.kind === "connect") {
        const m = state.modal;
        if (m.oauthPending) {
          if (key.name === "escape") {
            m.oauthPending.abort?.abort();
            state.modal = { kind: "none" };
            state.messages.push({ role: "notice", text: `cancelled OAuth sign-in for ${m.oauthPending.provider.name}` });
            paint();
          }
          return;
        }
        if (key.name === "escape") {
          if (m.enteringKeyFor) {
            m.enteringKeyFor = undefined;
            m.keyBuf = "";
            paint();
          } else if (m.choosingMethodFor) {
            m.choosingMethodFor = undefined;
            m.methodIndex = 0;
            paint();
          } else {
            state.modal = { kind: "none" };
            paint();
          }
          return;
        }
        if (m.choosingMethodFor) {
          const target = m.choosingMethodFor;
          const configProviders = readConfigProviders();
          const methods = resolveProviderConnectMethods(target, { env: process.env, configProviders });
          if (key.name === "up" || (key.ctrl && key.name === "p")) {
            if (methods.length > 0) m.methodIndex = ((m.methodIndex ?? 0) - 1 + methods.length) % methods.length;
            paint();
            return;
          }
          if (key.name === "down" || (key.ctrl && key.name === "n")) {
            if (methods.length > 0) m.methodIndex = ((m.methodIndex ?? 0) + 1) % methods.length;
            paint();
            return;
          }
          if (key.name === "return" || key.name === "enter") {
            const meth = methods[m.methodIndex ?? 0];
            if (!meth) return;
            if (meth.kind === "device" || meth.kind === "pkce") {
              startOAuthConnect(target, meth);
              return;
            }
            if (meth.kind === "free") {
              const freeModels = freePickerModels(process.env);
              const firstFree = freeModels[0];
              if (rt.connectProvider) {
                const live = rt.connectProvider("opencode", {
                  model: firstFree?.id ?? "big-pickle",
                  apiKey: "public",
                  baseUrl: firstFree?.baseUrl ?? "https://opencode.ai/inference/openai/v1",
                });
                state.provider = live.provider;
                state.model = live.model;
              }
              state.messages.push({
                role: "notice",
                text: `connected OpenCode Free models · model → ${state.model}`,
              });
              state.modal = { kind: "none" };
              paint();
              return;
            }
            if (meth.kind === "local") {
              saveUserEnvVar("OLLAMA_HOST", "http://localhost:11434");
              if (rt.connectProvider) {
                const live = rt.connectProvider("ollama", { model: target.defaultModel, envVar: "OLLAMA_HOST" });
                state.provider = live.provider;
                state.model = live.model;
              }
              state.messages.push({ role: "notice", text: `connected Ollama · model → ${state.model}` });
              state.modal = { kind: "none" };
              paint();
              return;
            }
            if (meth.kind === "disconnect") {
              m.choosingMethodFor = undefined;
              m.methodIndex = 0;
              if (rt.kernelClient) {
                void deleteOAuthTokenViaKernel(rt.kernelClient, target.id)
                  .then(() => {
                    state.messages.push({ role: "notice", text: `disconnected OAuth token for ${target.name}` });
                    paint();
                  })
                  .catch((err) => {
                    state.messages.push({
                      role: "notice",
                      text: `disconnect failed for ${target.name}: ${err instanceof Error ? err.message : String(err)}`,
                    });
                    paint();
                  });
              } else {
                deleteOAuthToken(target.id);
                state.messages.push({ role: "notice", text: `disconnected OAuth token for ${target.name}` });
              }
              paint();
              return;
            }
            // Default: API key entry
            m.choosingMethodFor = undefined;
            m.enteringKeyFor = target;
            m.keyBuf = "";
            paint();
          }
          return;
        }
        if (m.enteringKeyFor) {
          if (key.name === "return" || key.name === "enter") {
            const secret = (m.keyBuf ?? "").trim();
            const target = m.enteringKeyFor;
            if (secret) {
              saveUserEnvVar(target.envVar, secret);
              if (rt.connectProvider) {
                const live = rt.connectProvider(target.id, { model: target.defaultModel, envVar: target.envVar });
                state.provider = live.provider;
                state.model = live.model;
              }
              state.messages.push({ role: "notice", text: `connected ${target.name} · model → ${state.model}` });
            }
            state.modal = { kind: "none" };
            paint();
            return;
          }
          if (key.name === "backspace") {
            m.keyBuf = (m.keyBuf ?? "").slice(0, -1);
            paint();
            return;
          }
          if (typeof key.sequence === "string" && key.sequence.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
            m.keyBuf = (m.keyBuf ?? "") + key.sequence;
            paint();
          }
          return;
        }
        const options = getConnectOptions(m.query);
        if (key.name === "up" || (key.ctrl && key.name === "p")) {
          if (options.length > 0) m.index = (m.index - 1 + options.length) % options.length;
          paint();
          return;
        }
        if (key.name === "down" || (key.ctrl && key.name === "n")) {
          if (options.length > 0) m.index = (m.index + 1) % options.length;
          paint();
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          const picked = options[m.index];
          if (picked) {
            const configProviders = readConfigProviders();
            const methods = resolveProviderConnectMethods(picked, { env: process.env, configProviders });
            if (methods.length > 1) {
              m.choosingMethodFor = picked;
              m.methodIndex = 0;
            } else if (picked.id === "ollama") {
              saveUserEnvVar("OLLAMA_HOST", "http://localhost:11434");
              if (rt.connectProvider) {
                const live = rt.connectProvider("ollama", { model: picked.defaultModel, envVar: "OLLAMA_HOST" });
                state.provider = live.provider;
                state.model = live.model;
              }
              state.modal = { kind: "none" };
            } else {
              m.enteringKeyFor = picked;
              m.keyBuf = "";
            }
            paint();
          }
          return;
        }
        if (key.name === "backspace") {
          m.query = m.query.slice(0, -1);
          m.index = 0;
          paint();
          return;
        }
        if (typeof key.sequence === "string" && key.sequence.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
          m.query += key.sequence;
          m.index = 0;
          paint();
        }
        return;
      }

      if (state.modal.kind === "model") {
        const m = state.modal;
        const scope = resolveModelModalScope({
          env: process.env,
          currentProvider: state.provider,
          showAll: m.showAll,
          scope: m.scope,
        });
        const options = getModelModalOptions(m.query, m.favorites, m.recent, {
          env: process.env,
          currentProvider: state.provider,
          scope,
        });
        if (key.name === "escape") {
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (key.name === "tab") {
          const hasFree = !isFreeModelsDisabled(process.env) && freePickerModels(process.env).length > 0;
          const order: ModelModalScope[] = hasFree ? ["connected", "free", "all"] : ["connected", "all"];
          const nextScope = order[(order.indexOf(scope) + 1) % order.length]!;
          m.scope = nextScope;
          m.showAll = nextScope === "all";
          m.index = 0;
          paint();
          return;
        }
        if (key.ctrl && (key.name === "a" || key.name === "p")) {
          const cur = options[m.index];
          openConnectModal(cur?.wizardProviderId ?? "");
          return;
        }
        if (key.ctrl && key.name === "f") {
          const cur = options[m.index];
          if (cur) {
            const res = toggleFavoriteModel(cur.id);
            m.favorites = new Set(res.favorites);
            paint();
          }
          return;
        }
        if (key.name === "up") {
          if (options.length > 0) m.index = (m.index - 1 + options.length) % options.length;
          paint();
          return;
        }
        if (key.name === "down") {
          if (options.length > 0) m.index = (m.index + 1) % options.length;
          paint();
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          const picked = options[m.index];
          if (picked) {
            const avail = new Set<string>([...detectAvailableProviders(process.env), ...detectConfiguredPresets(process.env)]);
            if (!isModelProviderConfigured(picked, avail, process.env)) {
              openConnectModal(picked.wizardProviderId ?? picked.provider);
              return;
            }
            recordRecentModel(picked.id);
            const pid = (picked.wizardProviderId ?? picked.provider).toLowerCase();
            const isPublicOpenCodeFree =
              pid === "opencode" &&
              picked.isFree === true &&
              !process.env.OPENCODE_API_KEY?.trim() &&
              !hasStoredOAuthToken("opencode");
            if (rt.connectProvider && (state.provider !== picked.provider || isPublicOpenCodeFree)) {
              const live = rt.connectProvider(picked.wizardProviderId ?? picked.provider, {
                model: picked.id,
                envVar: picked.envVar,
                ...(picked.baseUrl ? { baseUrl: picked.baseUrl } : {}),
                ...(isPublicOpenCodeFree ? { apiKey: "public" } : {}),
              });
              state.provider = live.provider;
              state.model = live.model;
            } else {
              rt.setModel?.(picked.id);
              state.model = runtime.model;
              state.provider = rt.providerName ?? picked.provider;
            }
            state.messages.push({ role: "notice", text: `model → ${state.model} (${state.provider})` });
          }
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (key.name === "backspace") {
          m.query = m.query.slice(0, -1);
          m.index = 0;
          paint();
          return;
        }
        if (typeof key.sequence === "string" && key.sequence.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
          m.query += key.sequence;
          m.index = 0;
          paint();
        }
        return;
      }

      if (key.shift && key.name === "tab") {
        state.planMode = !state.planMode;
        rt.setPlanMode?.(state.planMode);
        paint();
        return;
      }
      if (key.ctrl && key.name === "t") {
        state.effort = applyReasoningEffort(cycleReasoningEffort(state.effort));
        paint();
        return;
      }
      if (key.ctrl && key.name === "p") {
        state.input = "/";
        state.slashIndex = 0;
        paint();
        return;
      }
      // HorizonCode-style Ctrl+X leader chords (m model, p connect, t theme, l sessions, n new, s status, v effort, q exit)
      if (!state.busy && (leaderMachine.isArmed() || (key.ctrl && key.name === "x" && state.input === ""))) {
        const matched = leaderMachine.feed({
          name: key.name,
          ctrl: key.ctrl,
          meta: key.meta,
          shift: key.shift,
          sequence: key.sequence ?? _s,
        });
        if (matched === "leader-armed") {
          state.leaderHint = "ctrl+x … (m model · p connect · t theme · l sessions · n new · s status · v effort · q exit)";
          paint();
          return;
        }
        state.leaderHint = undefined;
        const map: Record<string, string> = {
          "model.list": "/model",
          "provider.connect": "/connect",
          "theme.switch": "/theme",
          "session.list": "/sessions",
          "session.new": "/new",
          "status.view": "/status",
          "variant.list": "/effort",
          "app.exit": "/exit",
        };
        if (matched !== null && map[matched]) {
          executeSlash(map[matched]!);
          return;
        }
        paint();
        return;
      }
      if (state.leaderHint) {
        state.leaderHint = undefined;
      }
      if (key.name === "pageup" || (key.ctrl && key.name === "u") || (key.shift && key.name === "up")) {
        const cols = stdout.columns || 120;
        const rows = stdout.rows || 36;
        const maxScroll = computeMaxScrollOffset(state, cols, rows);
        state.scrollOffset = Math.min(maxScroll, state.scrollOffset + (key.shift ? 3 : 6));
        paint();
        return;
      }
      if (key.name === "pagedown" || (key.ctrl && key.name === "d") || (key.shift && key.name === "down")) {
        state.scrollOffset = Math.max(0, state.scrollOffset - (key.shift ? 3 : 6));
        paint();
        return;
      }
      if (key.name === "end" && state.scrollOffset > 0 && state.input === "") {
        state.scrollOffset = 0;
        paint();
        return;
      }

      const slashHits = getSlashPopupMatches(state.input);
      if (slashHits.length > 0) {
        if (key.name === "down" || (key.ctrl && key.name === "n")) {
          state.slashIndex = (state.slashIndex + 1) % slashHits.length;
          paint();
          return;
        }
        if (key.name === "up") {
          state.slashIndex = (state.slashIndex - 1 + slashHits.length) % slashHits.length;
          paint();
          return;
        }
        if (key.name === "escape") {
          state.input = "";
          state.slashIndex = 0;
          paint();
          return;
        }
        if (key.name === "tab") {
          const picked = slashHits[Math.min(state.slashIndex, slashHits.length - 1)];
          if (picked) {
            state.input = picked.cmd + " ";
            state.slashIndex = 0;
            paint();
          }
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          if (state.input.trim() === "/") {
            state.input = "";
            state.slashIndex = 0;
            paint();
            return;
          }
          const picked = slashHits[Math.min(state.slashIndex, slashHits.length - 1)];
          state.input = "";
          state.slashIndex = 0;
          if (picked) executeSlash(picked.cmd);
          return;
        }
      }

      // Unified `@` mention popup (files + skills + MCP servers/tools)
      const mentionQuery = extractMentionQuery(state.input);
      if (mentionQuery) {
        if (!state.mentionItems) {
          state.mentionItems = collectMentionItems({ workspace: state.workspace, mcpServers: mcpObj });
        }
        const mHits = filterMentionItems(state.mentionItems, mentionQuery.query, 9);
        if (mHits.length > 0) {
          if (key.name === "down" || (key.ctrl && key.name === "n")) {
            state.mentionIndex = ((state.mentionIndex ?? 0) + 1) % mHits.length;
            paint();
            return;
          }
          if (key.name === "up") {
            state.mentionIndex = ((state.mentionIndex ?? 0) - 1 + mHits.length) % mHits.length;
            paint();
            return;
          }
          if (key.name === "tab" || key.name === "return" || key.name === "enter") {
            const picked = mHits[Math.min(state.mentionIndex ?? 0, mHits.length - 1)];
            if (picked) {
              state.input = applyMentionSelection(state.input, picked);
              if (state.vim?.enabled) state.vim.cursor = state.input.length;
              state.mentionIndex = 0;
              paint();
              return;
            }
          }
          if (key.name === "escape" && (!state.vim?.enabled || state.vim.mode !== "insert")) {
            state.mentionItems = undefined;
            state.mentionIndex = 0;
            paint();
            return;
          }
        }
      }

      // Composer Vim mode state machine when enabled via `/vim`
      if (state.vim?.enabled) {
        const vimRes = handleVimComposerKey(state.input, state.vim, {
          name: key.name,
          ctrl: key.ctrl,
          meta: key.meta,
          shift: key.shift,
          sequence: key.sequence ?? _s,
        });
        if (vimRes.handled) {
          state.input = vimRes.text;
          state.vim = vimRes.state;
          state.slashIndex = 0;
          state.mentionIndex = 0;
          if (vimRes.submit) {
            const submitted = state.input.trim();
            state.input = "";
            if (submitted.startsWith("/")) {
              executeSlash(submitted);
            } else if (submitted && !state.busy) {
              void runPromptTurn(submitted).catch((err) => {
                state.messages.push({ role: "notice", text: `turn failed: ${err instanceof Error ? err.message : String(err)}` });
                paint();
              });
            } else {
              paint();
            }
            return;
          }
          if (extractMentionQuery(state.input) && !state.mentionItems) {
            state.mentionItems = collectMentionItems({ workspace: state.workspace, mcpServers: mcpObj });
          }
          paint();
          return;
        }
      }

      if (key.name === "return" || key.name === "enter") {
        const submitted = state.input.trim();
        state.input = "";
        state.slashIndex = 0;
        state.mentionIndex = 0;
        if (!submitted) {
          paint();
          return;
        }
        if (submitted.startsWith("/")) {
          executeSlash(submitted);
        } else if (!state.busy) {
          void runPromptTurn(submitted).catch((err) => {
            state.messages.push({
              role: "notice",
              text: `turn failed: ${err instanceof Error ? err.message : String(err)}`,
            });
            paint();
          });
        }
        return;
      }
      if (key.name === "backspace") {
        state.input = state.input.slice(0, -1);
        state.slashIndex = 0;
        state.mentionIndex = 0;
        paint();
        return;
      }
      if (typeof key.sequence === "string" && key.sequence.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
        state.input += key.sequence;
        state.slashIndex = 0;
        state.mentionIndex = 0;
        if (key.sequence.includes("@") && !state.mentionItems) {
          state.mentionItems = collectMentionItems({ workspace: state.workspace, mcpServers: mcpObj });
        }
        paint();
      }
    };

    const onMouseData = (chunk: Buffer | string): void => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!str.includes("\x1b[<")) return;
      const sgr = /\x1b\[<(\d+);\d+;\d+[mM]/g;
      let m: RegExpExecArray | null;
      let changed = false;
      const maxScroll = computeMaxScrollOffset(state, stdout.columns || 120, stdout.rows || 36);
      while ((m = sgr.exec(str)) !== null) {
        const btn = Number(m[1]);
        if (btn === 64) {
          const next = Math.min(maxScroll, state.scrollOffset + 3);
          if (next !== state.scrollOffset) { state.scrollOffset = next; changed = true; }
        } else if (btn === 65) {
          const next = Math.max(0, state.scrollOffset - 3);
          if (next !== state.scrollOffset) { state.scrollOffset = next; changed = true; }
        }
      }
      if (changed) paint();
    };

    try {
      stdin.setRawMode?.(true);
      stdin.resume?.();
      readline.emitKeypressEvents(stdin);
      esc.enterFullscreen();
      esc.markCursorHidden();
      stdout.write("\x1b[?25l\x1b[?1000h\x1b[?1006h");
      stdout.on?.("error", onStdoutError);
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);
      process.on("SIGHUP", onSigHup);
      process.on("uncaughtException", onUncaughtException);
      process.on("exit", onProcessExit);
      stdin.on("keypress", onKey);
      stdin.on("data", onMouseData);
      stdout.on("resize", paint);
      paint();
      if (opts.initialMessage && opts.initialMessage.trim() !== "") {
        const initial = opts.initialMessage.trim();
        if (initial.startsWith("/")) {
          executeSlash(initial);
        } else {
          void runPromptTurn(initial).catch((err) => {
            state.messages.push({
              role: "notice",
              text: `turn failed: ${err instanceof Error ? err.message : String(err)}`,
            });
            paint();
          });
        }
      }
    } catch {
      exit(1);
    }
  });
}
