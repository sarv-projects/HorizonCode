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
import { detectAvailableProviders, persistThemeMode, saveUserEnvVar } from "../core/config";
import { effectHostKernelMode } from "../core/effect-kernel-mutation-route";
import { parsePermissionMode } from "../core/permission-mode";
import { BUILTIN_SLASH_REGISTRY } from "../core/slash-registry";
import { fuzzyScore } from "./fuzzy";
import { allCatalogProviders, detectConfiguredPresets } from "../core/provider-presets";
import { copyText, formatCopyNotice } from "./clipboard";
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

/** Resolve active Studio TUI palette respecting `NO_COLOR`, `TERM=dumb`, `detectColorLevel()`, and `themeMode()`. */
export function studioPalette(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = true,
): StudioPalette {
  const level = detectColorLevel(env, isTTY);
  if (level === 0) return NO_COLOR_PALETTE;
  const mode = themeMode();
  if (mode === "mono" || level < 3) return MONO_PALETTE;
  const resolved = mode === "dark" || mode === "light" ? mode : detectTheme(env);
  return resolved === "light" ? LIGHT_PALETTE : DARK_PALETTE;
}

/* ------------------------------ view state ------------------------------ */

export interface StudioMessage {
  readonly role: "user" | "assistant" | "notice";
  text: string;
}

export type StudioModal =
  | { kind: "none" }
  | { kind: "connect"; query: string; index: number; enteringKeyFor?: WizardProviderOption; keyBuf?: string }
  | { kind: "model"; query: string; index: number; favorites: Set<string>; recent: string[]; showAll?: boolean }
  | { kind: "approval"; title: string; lines: string[]; canAlways: boolean }
  | { kind: "question"; title: string; lines: string[]; input: string };

export interface StudioState {
  readonly version: string;
  readonly workspace: string;
  readonly branch?: string;
  kernelMode: string;
  readonly mcpCount: number;
  planMode: boolean;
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
  "status",
  "mcp",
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

export function getConnectOptions(query: string): WizardProviderOption[] {
  const all: WizardProviderOption[] = allCatalogProviders().map((p) => ({
    id: p.id,
    name: p.name,
    envVar: p.envVar,
    ...(p.keyPrefix ? { keyPrefix: p.keyPrefix } : {}),
    defaultModel: p.defaultModel,
    description: p.description,
  }));
  const q = query.trim().toLowerCase();
  if (!q) return all;
  return all.filter(
    (p) => fuzzyScore(q, `${p.name} ${p.id} ${p.envVar} ${p.description}`) >= 0,
  );
}

export function getModelModalOptions(
  query: string,
  favorites: ReadonlySet<string>,
  recent: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv; currentProvider?: string; showAll?: boolean },
): CuratedModelOption[] {
  const q = query.trim().toLowerCase();
  const recentOrder = new Map(recent.map((id, i) => [id, i]));
  const env = opts?.env ?? process.env;
  let list = opts?.showAll === true
    ? [...allPickerModels()]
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
  const modePill = state.planMode
    ? `${FG_AMBER}${BOLD}Plan Mode (Staged)`
    : `${FG_TEAL}${BOLD}Build · Guarded`;
  const modelLineLeft = `${FG_MUTED}${fitPlain(state.model, Math.max(14, contentW - 36))} ${FG_DIM}· ${state.provider} · ${state.effort}`;
  const f1Gap = Math.max(1, contentW - visibleWidth(strip(modelLineLeft)) - visibleWidth(strip(modePill)));
  putAt(H - 2, padX, `${BG_CANVAS}${modelLineLeft}${" ".repeat(f1Gap)}${modePill}`);

  if (state.leaderHint) {
    putAt(H - 1, padX, `${BG_CANVAS}${FG_TEAL}${fitPlain(state.leaderHint, contentW)}`);
  } else {
    const wsLeft = `${FG_DIM}${fitPlain(shortWorkspace(state.workspace, state.branch), Math.max(16, contentW - 36))}`;
    const hintsRight = `${FG_DIM}shift+tab mode · ctrl+p commands · ctrl+t effort`;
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
    }
  }

  // --- Centered Rounded Modal: Connect a Provider (/connect) ---
  if (state.modal.kind === "connect") {
    const mW = Math.min(68, Math.max(44, W - 10));
    const providers = getConnectOptions(state.modal.query);
    const mH = state.modal.enteringKeyFor ? 10 : Math.min(H - 4, 9 + Math.min(14, Math.max(1, providers.length)));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));
    const mInner = mW - 2;

    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);

    const titleLeft = `${FG_TEXT}${BOLD}Connect Provider ${FG_DIM}(${providers.length} models.dev)`;
    const titleRight = `${FG_DIM}esc`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);

    if (state.modal.enteringKeyFor) {
      const target = state.modal.enteringKeyFor;
      const masked = state.modal.keyBuf ? "•".repeat(Math.min(34, state.modal.keyBuf.length)) : "";
      const envPathLabel = process.platform === "win32" ? "%USERPROFILE%\\.config\\horizon\\env" : "~/.config/horizon/env";
      putAt(my + 3, mx + 3, `${BG_MODAL}${FG_TEAL}${BOLD}${target.name} ${FG_MUTED}(${target.envVar})`);
      putAt(my + 5, mx + 3, `${BG_MODAL}${FG_TEXT}→ ${masked}${BG_SEL} ${BG_MODAL}`);
      putAt(my + 7, mx + 3, `${BG_MODAL}${FG_DIM}Enter saves to ${envPathLabel} (0600) & hot-swaps live · Esc back`);
    } else {
      const searchStr =
        state.modal.query === ""
          ? `${BG_SEL}${FG_SEL}S${RESET}${BG_MODAL}${FG_DIM}earch providers…`
          : `${FG_TEXT}${fitPlain(state.modal.query, mInner - 6)}${BG_SEL} ${BG_MODAL}`;
      putAt(my + 3, mx + 3, `${BG_MODAL}${searchStr}`);
      putAt(my + 5, mx + 3, `${BG_MODAL}${FG_TEAL}${BOLD}Providers`);

      const avail = new Set<string>([...detectAvailableProviders(env), ...detectConfiguredPresets(env)]);
      const maxItems = Math.max(1, mH - 8);
      const sel = Math.min(Math.max(0, state.modal.index), Math.max(0, providers.length - 1));
      const start = sel >= maxItems ? sel - maxItems + 1 : 0;
      const slice = providers.slice(start, start + maxItems);
      slice.forEach((p, i) => {
        const isSel = start + i === sel;
        const hasKey =
          p.id === "ollama"
            ? Boolean(env.OLLAMA_HOST?.trim()) || avail.has("ollama")
            : Boolean(env[p.envVar]?.trim()) || avail.has(p.id);
        const rightTag = hasKey ? `$${p.envVar}` : "";
        const rowW = mInner - 2;
        if (isSel) {
          const leftPlain = ` ${hasKey ? "✓" : " "} ${p.name}`;
          const gap = Math.max(1, rowW - leftPlain.length - rightTag.length - 1);
          putAt(my + 6 + i, mx + 2, `${BG_SEL}${FG_SEL}${leftPlain}${" ".repeat(gap)}${rightTag} `);
        } else {
          const leftStr = ` ${hasKey ? `${FG_GREEN}✓` : " "} ${FG_TEXT}${p.name}`;
          const gap = Math.max(1, rowW - visibleWidth(strip(leftStr)) - rightTag.length - 1);
          putAt(my + 6 + i, mx + 2, `${BG_MODAL}${leftStr}${" ".repeat(gap)}${FG_MUTED}${rightTag} `);
        }
      });
    }
  }

  // --- Centered Rounded Modal: Select Model (/model) ---
  if (state.modal.kind === "model") {
    const mW = Math.min(78, Math.max(52, W - 8));
    const models = getModelModalOptions(state.modal.query, state.modal.favorites, state.modal.recent, {
      env,
      currentProvider: state.provider,
      showAll: state.modal.showAll,
    });
    const mH = Math.min(H - 4, 10 + Math.min(14, Math.max(1, models.length)));
    const mx = Math.max(0, Math.floor((W - mW) / 2));
    const my = Math.max(1, Math.floor((H - mH) / 2));
    const mInner = mW - 2;

    putAt(my, mx, `${BG_CANVAS}${FG_TEAL}╭${"─".repeat(mInner)}╮`);
    for (let r = 1; r < mH - 1; r += 1) {
      putAt(my + r, mx, `${BG_CANVAS}${FG_TEAL}│${BG_MODAL}${" ".repeat(mInner)}${BG_CANVAS}${FG_TEAL}│`);
    }
    putAt(my + mH - 1, mx, `${BG_CANVAS}${FG_TEAL}╰${"─".repeat(mInner)}╯`);

    const scopeLabel = state.modal.showAll
      ? `${FG_AMBER}[all · ${models.length}]`
      : `${FG_GREEN}[connected · ${models.length}]`;
    const titleLeft = `${FG_TEXT}${BOLD}Select Model ${scopeLabel}`;
    const titleRight = `${FG_DIM}esc`;
    const tGap = Math.max(1, mInner - 4 - visibleWidth(strip(titleLeft)) - 3);
    putAt(my + 1, mx + 3, `${BG_MODAL}${titleLeft}${" ".repeat(tGap)}${titleRight}`);

    const searchStr =
      state.modal.query === ""
        ? `${BG_SEL}${FG_SEL}S${RESET}${BG_MODAL}${FG_DIM}earch models…`
        : `${FG_TEXT}${fitPlain(state.modal.query, mInner - 6)}${BG_SEL} ${BG_MODAL}`;
    putAt(my + 3, mx + 3, `${BG_MODAL}${searchStr}`);

    const avail = new Set<string>([...detectAvailableProviders(env), ...detectConfiguredPresets(env)]);
    const maxItems = Math.max(1, mH - 8);
    const sel = Math.min(Math.max(0, state.modal.index), Math.max(0, models.length - 1));
    const start = sel >= maxItems ? sel - maxItems + 1 : 0;
    const slice = models.slice(start, start + maxItems);
    if (slice.length === 0) {
      const emptyMsg = !state.modal.showAll
        ? "No connected models — press Ctrl+A to /connect or Tab for all"
        : "No matching models — press Ctrl+A to /connect";
      putAt(my + 5, mx + 3, `${BG_MODAL}${FG_DIM}${fitPlain(emptyMsg, mInner - 4)}`);
    } else {
      slice.forEach((m, i) => {
        const isSel = start + i === sel;
        const ready = isModelProviderConfigured(m, avail, env);
        const fav = state.modal.kind === "model" && state.modal.favorites.has(m.id) ? "★ " : "";
        const rightTag = m.id === state.model ? "active" : ready ? m.providerName : `${m.providerName} (no key)`;
        const rowW = mInner - 2;
        const maxLeft = Math.max(12, rowW - rightTag.length - 4);
        const nameText = fitPlain(m.name, maxLeft);
        if (isSel) {
          const leftPlain = `  ${fav}${nameText}`;
          const gap = Math.max(1, rowW - visibleWidth(leftPlain) - rightTag.length - 1);
          putAt(my + 5 + i, mx + 2, `${BG_SEL}${FG_SEL}${leftPlain}${" ".repeat(gap)}${rightTag} `);
        } else {
          const mark = m.id === state.model ? `${FG_TEAL}● ` : ready ? `${FG_GREEN}✓ ` : `${FG_DIM}  `;
          const leftStr = `${mark}${FG_AMBER}${fav}${FG_TEXT}${nameText}`;
          const gap = Math.max(1, rowW - visibleWidth(strip(leftStr)) - rightTag.length - 1);
          putAt(my + 5 + i, mx + 2, `${BG_MODAL}${leftStr}${" ".repeat(gap)}${FG_MUTED}${rightTag} `);
        }
      });
    }
    putAt(
      my + mH - 2,
      mx + 3,
      `${BG_MODAL}${FG_TEXT}enter ${FG_DIM}select   ${FG_TEXT}tab ${FG_DIM}scope   ${FG_TEXT}ctrl+a ${FG_DIM}connect   ${FG_TEXT}ctrl+f ${FG_DIM}fav`,
    );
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
    providerName?: string;
    kernelMode?: string | (() => string);
    newSession?: () => unknown;
    setModel?: (m: string) => string;
    connectProvider?: (p: string, o?: { model?: string; envVar?: string }) => { provider: string; model: string };
    setPlanMode?: (on: boolean) => void;
    setPermissionMode?: (mode: string) => void;
    permissionMode?: (() => string) | string;
    contextUsage?: () => { model: string; window: number; estimatedInput: number; maxOutput: number; messages: number; historyLimit: number } | undefined;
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
    config?: { mcp?: { servers?: Record<string, { command?: string; url?: string; enabled?: boolean }> } & Record<string, { command?: string; url?: string; enabled?: boolean }> };
  };
  const mcpObj = (rt.config?.mcp?.servers ?? rt.config?.mcp ?? {}) as Record<string, { command?: string; url?: string; enabled?: boolean }>;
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
    const clean = rawLines.map((l) => sanitizeText(strip(l))).filter((l) => l.trim() !== "");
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

    const onSigInt = (): void => exit(130);
    const onSigTerm = (): void => exit(143);
    const restoreTerminal = (): void => {
      try {
        stdin.setRawMode?.(wasRaw);
      } catch {
        /* ignore */
      }
      try {
        stdout.write(`${syncEnabled() ? SYNC_END : ""}\x1b[?25h\x1b[?1049l`);
      } catch {
        /* ignore */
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
      process.removeListener("exit", onProcessExit);
      stdin.removeListener("keypress", onKey);
      stdout.removeListener("resize", paint);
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
        const next = applyReasoningEffort(cycleReasoningEffort(state.effort));
        state.effort = next;
        state.messages.push({ role: "notice", text: `reasoning effort → ${next}` });
        paint();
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
          state.messages.push({
            role: "notice",
            text: `mode: ${curMode} (use default|plan|accept-edits|full-auto|read-only|bypass-permissions)`,
          });
        } else {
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
        }
        paint();
        return;
      }
      if (verb === "/theme" || verb === "/themes") {
        const order: ThemeMode[] = ["dark", "light", "auto", "mono"];
        const requested = arg.toLowerCase() as ThemeMode;
        const next: ThemeMode = order.includes(requested)
          ? requested
          : order[(order.indexOf(themeMode()) + 1) % order.length]!;
        setThemeMode(next);
        void persistThemeMode(next).catch(() => {});
        state.messages.push({ role: "notice", text: `theme → ${next}` });
        paint();
        return;
      }
      if (verb === "/agent") {
        if (!arg) {
          state.messages.push({ role: "notice", text: formatAgentProfileList(currentAgentProfile()) });
        } else {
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
        }
        paint();
        return;
      }
      if (verb === "/config" || verb === "/settings") {
        state.messages.push({
          role: "notice",
          text: formatConfigSummary({
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            theme: themeMode(),
            agentProfile: currentAgentProfile(),
            effectHostMode: effectHostKernelMode(),
            workspace: state.workspace,
            configPath: "~/.config/horizon/config.json",
            mcpCount: state.mcpCount,
          }),
        });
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
      if (verb === "/sessions") {
        if (/^delete\s+\S+/i.test(arg.trim())) {
          const target = arg.trim().replace(/^delete\s+/i, "").trim();
          if (typeof rt.deleteSession === "function") {
            try {
              const out = rt.deleteSession(target);
              state.messages.push({
                role: "notice",
                text: out.deleted
                  ? out.switchedTo
                    ? `deleted session ${target} (switched → ${out.switchedTo.slice(0, 8)})`
                    : `deleted session ${target}`
                  : `no session matched ${target}`,
              });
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
            state.messages.push({ role: "notice", text: `switched session → ${hit.id.slice(0, 8)} (${hit.title ?? "untitled"})` });
          }
        } else if (sorted.length === 0) {
          state.messages.push({ role: "notice", text: "no saved sessions" });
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
      if (verb === "/help" || verb === "/?") {
        state.messages.push({
          role: "notice",
          text: "commands: /connect, /model, /effort, /plan, /mode, /agent, /theme, /sessions, /fork, /rename, /status, /config, /mcp, /context, /changes, /apply, /discard, /reconcile, /copy, /stash, /clear, /exit · shortcuts: Ctrl+P palette, Ctrl+T effort, Shift+Tab plan, Ctrl+X m/p/t/l/n/s/v/q",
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

      if (state.modal.kind === "connect") {
        const m = state.modal;
        if (key.name === "escape") {
          if (m.enteringKeyFor) {
            m.enteringKeyFor = undefined;
            m.keyBuf = "";
            paint();
          } else {
            state.modal = { kind: "none" };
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
            if (picked.id === "ollama") {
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
        const options = getModelModalOptions(m.query, m.favorites, m.recent, {
          env: process.env,
          currentProvider: state.provider,
          showAll: m.showAll,
        });
        if (key.name === "escape") {
          state.modal = { kind: "none" };
          paint();
          return;
        }
        if (key.name === "tab") {
          m.showAll = !m.showAll;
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
            if (rt.connectProvider && state.provider !== picked.provider) {
              const live = rt.connectProvider(picked.wizardProviderId ?? picked.provider, {
                model: picked.id,
                envVar: picked.envVar,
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
      if (key.name === "pageup") {
        const cols = stdout.columns || 120;
        const rows = stdout.rows || 36;
        const maxScroll = computeMaxScrollOffset(state, cols, rows);
        state.scrollOffset = Math.min(maxScroll, state.scrollOffset + 6);
        paint();
        return;
      }
      if (key.name === "pagedown") {
        state.scrollOffset = Math.max(0, state.scrollOffset - 6);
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

      if (key.name === "return" || key.name === "enter") {
        const submitted = state.input.trim();
        state.input = "";
        state.slashIndex = 0;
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
        paint();
        return;
      }
      if (typeof key.sequence === "string" && key.sequence.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
        state.input += key.sequence;
        state.slashIndex = 0;
        paint();
      }
    };

    try {
      stdin.setRawMode?.(true);
      stdin.resume?.();
      readline.emitKeypressEvents(stdin);
      stdout.write("\x1b[?1049h\x1b[?25l");
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);
      process.on("exit", onProcessExit);
      stdin.on("keypress", onKey);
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
