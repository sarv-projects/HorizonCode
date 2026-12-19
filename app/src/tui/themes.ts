/**
 * themes.ts — 34+ JSON-structured Studio TUI themes (OpenCode palette pattern)
 * plus custom JSON theme loading from `~/.config/horizon/themes/*.json` and
 * `<workspace>/.hz/themes/*.json`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detectColorLevel, detectTheme, setThemeMode, themeMode, type ThemeMode } from "./style";

export interface ThemePaletteHex {
  readonly neutral: string;
  readonly ink: string;
  readonly primary: string;
  readonly accent: string;
  readonly success: string;
  readonly warning: string;
  readonly error?: string;
  readonly info?: string;
}

export interface StudioThemeJson {
  readonly id: string;
  readonly name: string;
  readonly appearance: "dark" | "light";
  readonly palette: ThemePaletteHex;
}

export interface StudioThemeOption {
  readonly id: string;
  readonly name: string;
  readonly appearance: "dark" | "light" | "auto" | "mono";
  readonly detail: string;
  readonly source: "builtin" | "preset" | "custom";
  readonly palette?: ThemePaletteHex;
}

export interface ResolvedAnsiPalette {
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

/** 34 curated JSON-structured themes matching OpenCode's theme catalog. */
export const STUDIO_THEME_PRESETS: readonly StudioThemeJson[] = [
  { id: "tokyonight", name: "Tokyo Night", appearance: "dark", palette: { neutral: "#1a1b26", ink: "#c0caf5", primary: "#7aa2f7", accent: "#ff9e64", success: "#9ece6a", warning: "#e0af68", info: "#7dcfff" } },
  { id: "catppuccin", name: "Catppuccin Mocha", appearance: "dark", palette: { neutral: "#1e1e2e", ink: "#cdd6f4", primary: "#89b4fa", accent: "#f5c2e7", success: "#a6e3a1", warning: "#f9e2af", info: "#94e2d5" } },
  { id: "catppuccin-frappe", name: "Catppuccin Frappe", appearance: "dark", palette: { neutral: "#303446", ink: "#c6d0f5", primary: "#8caaee", accent: "#f4b8e4", success: "#a6d189", warning: "#e5c890", info: "#81c8be" } },
  { id: "catppuccin-macchiato", name: "Catppuccin Macchiato", appearance: "dark", palette: { neutral: "#24273a", ink: "#cad3f5", primary: "#8aadf4", accent: "#f5bde6", success: "#a6da95", warning: "#eed49f", info: "#8bd5ca" } },
  { id: "dracula", name: "Dracula", appearance: "dark", palette: { neutral: "#282a36", ink: "#f8f8f2", primary: "#bd93f9", accent: "#ff79c6", success: "#50fa7b", warning: "#f1fa8c", info: "#8be9fd" } },
  { id: "nord", name: "Nord", appearance: "dark", palette: { neutral: "#2e3440", ink: "#eceff4", primary: "#88c0d0", accent: "#81a1c1", success: "#a3be8c", warning: "#ebcb8b", info: "#8fbcbb" } },
  { id: "gruvbox", name: "Gruvbox", appearance: "dark", palette: { neutral: "#282828", ink: "#ebdbb2", primary: "#83a598", accent: "#fe8019", success: "#b8bb26", warning: "#fabd2f", info: "#8ec07c" } },
  { id: "one-dark", name: "One Dark", appearance: "dark", palette: { neutral: "#282c34", ink: "#abb2bf", primary: "#61afef", accent: "#c678dd", success: "#98c379", warning: "#e5c07b", info: "#56b6c2" } },
  { id: "solarized", name: "Solarized Dark", appearance: "dark", palette: { neutral: "#002b36", ink: "#93a1a1", primary: "#2aa198", accent: "#cb4b16", success: "#859900", warning: "#b58900", info: "#268bd2" } },
  { id: "monokai", name: "Monokai", appearance: "dark", palette: { neutral: "#272822", ink: "#f8f8f2", primary: "#66d9ef", accent: "#f92672", success: "#a6e22e", warning: "#e6db74", info: "#ae81ff" } },
  { id: "rosepine", name: "Rose Pine", appearance: "dark", palette: { neutral: "#191724", ink: "#e0def4", primary: "#9ccfd8", accent: "#ebbcba", success: "#31748f", warning: "#f6c177", info: "#c4a7e7" } },
  { id: "kanagawa", name: "Kanagawa", appearance: "dark", palette: { neutral: "#1f1f28", ink: "#dcd7ba", primary: "#7e9cd8", accent: "#d27e99", success: "#98bb6c", warning: "#e6c384", info: "#7fb4ca" } },
  { id: "everforest", name: "Everforest", appearance: "dark", palette: { neutral: "#2d353b", ink: "#d3c6aa", primary: "#83c092", accent: "#e67e80", success: "#a7c080", warning: "#dbbc7f", info: "#7fbbb3" } },
  { id: "ayu", name: "Ayu Dark", appearance: "dark", palette: { neutral: "#0b0e14", ink: "#bfbdb6", primary: "#39bae6", accent: "#ffb454", success: "#aad94c", warning: "#e6b450", info: "#59c2ff" } },
  { id: "aura", name: "Aura", appearance: "dark", palette: { neutral: "#15141b", ink: "#edecee", primary: "#a277ff", accent: "#ffca85", success: "#61ffca", warning: "#ffca85", info: "#82e2ff" } },
  { id: "carbonfox", name: "Carbonfox", appearance: "dark", palette: { neutral: "#161616", ink: "#f2f4f8", primary: "#78a9ff", accent: "#be95ff", success: "#25be6a", warning: "#f1c21b", info: "#33b1ff" } },
  { id: "cobalt2", name: "Cobalt2", appearance: "dark", palette: { neutral: "#193549", ink: "#ffffff", primary: "#ffc600", accent: "#ff9d00", success: "#3ad900", warning: "#ffc600", info: "#80fcff" } },
  { id: "cursor", name: "Cursor Dark", appearance: "dark", palette: { neutral: "#141414", ink: "#e4e4e7", primary: "#38bdf8", accent: "#a78bfa", success: "#4ade80", warning: "#fbbf24", info: "#67e8f9" } },
  { id: "cyberdream", name: "Cyberdream", appearance: "dark", palette: { neutral: "#16181a", ink: "#ffffff", primary: "#5ef1ff", accent: "#ff5ef1", success: "#5eff6c", warning: "#f1ff5e", info: "#5ea1ff" } },
  { id: "flexoki", name: "Flexoki Dark", appearance: "dark", palette: { neutral: "#100f0f", ink: "#cecdc3", primary: "#3aa99f", accent: "#da702c", success: "#879a39", warning: "#d0a215", info: "#4385be" } },
  { id: "github", name: "GitHub Dark", appearance: "dark", palette: { neutral: "#0d1117", ink: "#e6edf3", primary: "#58a6ff", accent: "#bc8cff", success: "#3fb950", warning: "#d29922", info: "#79c0ff" } },
  { id: "material", name: "Material Ocean", appearance: "dark", palette: { neutral: "#0f111a", ink: "#a6accd", primary: "#82aaff", accent: "#c792ea", success: "#c3e88d", warning: "#ffcb6b", info: "#89ddff" } },
  { id: "matrix", name: "Matrix", appearance: "dark", palette: { neutral: "#080c08", ink: "#b8f7c4", primary: "#00ff66", accent: "#39ff14", success: "#00e676", warning: "#c6ff00", info: "#69f0ae" } },
  { id: "mercury", name: "Mercury", appearance: "dark", palette: { neutral: "#15171c", ink: "#d8dee9", primary: "#7dd3fc", accent: "#94a3b8", success: "#6ee7b7", warning: "#fcd34d", info: "#93c5fd" } },
  { id: "nightowl", name: "Night Owl", appearance: "dark", palette: { neutral: "#011627", ink: "#d6deeb", primary: "#82aaff", accent: "#c792ea", success: "#addb67", warning: "#ecc48d", info: "#7fdbca" } },
  { id: "osaka-jade", name: "Osaka Jade", appearance: "dark", palette: { neutral: "#111c18", ink: "#d7e6de", primary: "#2dd4bf", accent: "#f59e0b", success: "#34d399", warning: "#fbbf24", info: "#5eead4" } },
  { id: "oxocarbon", name: "Oxocarbon", appearance: "dark", palette: { neutral: "#161616", ink: "#f2f4f8", primary: "#33b1ff", accent: "#ff7eb6", success: "#42be65", warning: "#ffe97b", info: "#82cfff" } },
  { id: "palenight", name: "Palenight", appearance: "dark", palette: { neutral: "#292d3e", ink: "#bfc7d5", primary: "#82aaff", accent: "#c792ea", success: "#c3e88d", warning: "#ffcb6b", info: "#89ddff" } },
  { id: "poimandres", name: "Poimandres", appearance: "dark", palette: { neutral: "#1b1e28", ink: "#e4f0fb", primary: "#5de4c7", accent: "#add7ff", success: "#5de4c7", warning: "#fffac2", info: "#89ddff" } },
  { id: "synthwave84", name: "Synthwave 84", appearance: "dark", palette: { neutral: "#262335", ink: "#ffffff", primary: "#36f9f6", accent: "#ff7edb", success: "#72f1b8", warning: "#fede5d", info: "#36f9f6" } },
  { id: "vercel", name: "Vercel", appearance: "dark", palette: { neutral: "#0a0a0a", ink: "#ededed", primary: "#0070f3", accent: "#7928ca", success: "#46a758", warning: "#f5a623", info: "#52a8ff" } },
  { id: "vesper", name: "Vesper", appearance: "dark", palette: { neutral: "#101010", ink: "#ffffff", primary: "#ffc799", accent: "#99ffe4", success: "#99ffe4", warning: "#ffc799", info: "#a0a0a0" } },
  { id: "zenburn", name: "Zenburn", appearance: "dark", palette: { neutral: "#3f3f3f", ink: "#dcdccc", primary: "#8cd0d3", accent: "#dfaf8f", success: "#7f9f7f", warning: "#f0dfaf", info: "#93e0e3" } },
  { id: "amoled", name: "AMOLED Black", appearance: "dark", palette: { neutral: "#000000", ink: "#f4f4f5", primary: "#14b8a6", accent: "#38bdf8", success: "#4ade80", warning: "#fbbf24", info: "#5eead4" } },
  { id: "alabaster", name: "Alabaster Light", appearance: "light", palette: { neutral: "#f7f7f7", ink: "#1f2328", primary: "#007acc", accent: "#7a3e9d", success: "#2e7d32", warning: "#b26a00", info: "#0284c7" } },
  { id: "github-light", name: "GitHub Light", appearance: "light", palette: { neutral: "#ffffff", ink: "#1f2328", primary: "#0969da", accent: "#8250df", success: "#1a7f37", warning: "#9a6700", info: "#0550ae" } },
];

type Rgb = [number, number, number];

function parseHex(hex: string | undefined, fallback: Rgb): Rgb {
  if (!hex) return fallback;
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
  }
  return fallback;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return [
    clamp(a[0] + (b[0] - a[0]) * t),
    clamp(a[1] + (b[1] - a[1]) * t),
    clamp(a[2] + (b[2] - a[2]) * t),
  ];
}

function fgAnsi([r, g, b]: Rgb): string {
  return `\x1b[38;2;${r};${g};${b}m`;
}

function bgAnsi([r, g, b]: Rgb): string {
  return `\x1b[48;2;${r};${g};${b}m`;
}

function relativeLuminance([r, g, b]: Rgb): number {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

/** Convert a JSON theme definition into a 24-bit ANSI `ResolvedAnsiPalette`. */
export function compileStudioTheme(theme: StudioThemeJson): ResolvedAnsiPalette {
  const bg = parseHex(theme.palette.neutral, theme.appearance === "light" ? [248, 250, 252] : [11, 13, 16]);
  const ink = parseHex(theme.palette.ink, theme.appearance === "light" ? [15, 23, 42] : [232, 236, 242]);
  const primary = parseHex(theme.palette.primary, [45, 212, 191]);
  const success = parseHex(theme.palette.success, [74, 222, 128]);
  const warning = parseHex(theme.palette.warning, [245, 158, 11]);
  const codeFg = parseHex(theme.palette.info ?? theme.palette.primary, primary);

  const surface = mixRgb(bg, ink, theme.appearance === "light" ? 0.06 : 0.07);
  const codeBg = mixRgb(bg, ink, theme.appearance === "light" ? 0.09 : 0.05);
  const modalBg = mixRgb(bg, ink, theme.appearance === "light" ? 0.04 : 0.06);
  const muted = mixRgb(bg, ink, 0.56);
  const dim = mixRgb(bg, ink, 0.36);
  const border = mixRgb(bg, ink, 0.24);
  const selText: Rgb = relativeLuminance(primary) > 0.52 ? [10, 14, 16] : [255, 255, 255];

  return {
    RESET: "\x1b[0m",
    BOLD: "\x1b[1m",
    BG_CANVAS: bgAnsi(bg),
    BG_SURFACE: bgAnsi(surface),
    BG_CODE: bgAnsi(codeBg),
    BG_MODAL: bgAnsi(modalBg),
    BG_SEL: bgAnsi(primary),
    FG_SEL: `${fgAnsi(selText)}\x1b[1m`,
    FG_TEXT: fgAnsi(ink),
    FG_MUTED: fgAnsi(muted),
    FG_DIM: fgAnsi(dim),
    FG_BORDER: fgAnsi(border),
    FG_TEAL: fgAnsi(primary),
    FG_GREEN: fgAnsi(success),
    FG_AMBER: fgAnsi(warning),
    FG_CODE: fgAnsi(codeFg),
  };
}

/** Parse an OpenCode-compatible or flat HorizonCode theme JSON object. */
export function parseStudioThemeJson(raw: unknown, fallbackId: string): StudioThemeJson | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().toLowerCase() : fallbackId.toLowerCase();
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : id;

  // Support OpenCode format: { dark: { palette: {...} }, light: { palette: {...} } }
  const darkBlock = obj.dark && typeof obj.dark === "object" ? (obj.dark as Record<string, unknown>) : undefined;
  const lightBlock = obj.light && typeof obj.light === "object" ? (obj.light as Record<string, unknown>) : undefined;
  const directPalette = obj.palette && typeof obj.palette === "object" ? (obj.palette as Record<string, unknown>) : undefined;

  const chosen =
    directPalette ??
    (darkBlock?.palette && typeof darkBlock.palette === "object"
      ? (darkBlock.palette as Record<string, unknown>)
      : lightBlock?.palette && typeof lightBlock.palette === "object"
        ? (lightBlock.palette as Record<string, unknown>)
        : undefined);
  if (!chosen) return null;

  const neutral = typeof chosen.neutral === "string" ? chosen.neutral : undefined;
  const ink = typeof chosen.ink === "string" ? chosen.ink : undefined;
  const primary = typeof chosen.primary === "string" ? chosen.primary : undefined;
  if (!neutral || !ink || !primary) return null;

  const appearance: "dark" | "light" =
    obj.appearance === "light" || (!directPalette && !darkBlock && Boolean(lightBlock))
      ? "light"
      : relativeLuminance(parseHex(neutral, [11, 13, 16])) > 0.55
        ? "light"
        : "dark";

  return {
    id,
    name,
    appearance,
    palette: {
      neutral,
      ink,
      primary,
      accent: typeof chosen.accent === "string" ? chosen.accent : primary,
      success: typeof chosen.success === "string" ? chosen.success : "#4ade80",
      warning: typeof chosen.warning === "string" ? chosen.warning : "#f59e0b",
      ...(typeof chosen.error === "string" ? { error: chosen.error } : {}),
      ...(typeof chosen.info === "string" ? { info: chosen.info } : {}),
    },
  };
}

/** Load custom JSON themes from `~/.config/horizon/themes` and `<workspace>/.hz/themes`. */
export function loadCustomStudioThemes(opts?: { workspace?: string; home?: string }): StudioThemeJson[] {
  const home = opts?.home ?? os.homedir();
  const dirs = [
    path.join(home, ".config", "horizon", "themes"),
    ...(opts?.workspace ? [path.join(opts.workspace, ".hz", "themes")] : []),
  ];
  const out: StudioThemeJson[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      continue;
    }
    for (const file of entries) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        const theme = parseStudioThemeJson(parsed, file.replace(/\.json$/i, ""));
        if (theme && !seen.has(theme.id)) {
          seen.add(theme.id);
          out.push(theme);
        }
      } catch {
        // Ignore malformed custom theme files
      }
    }
  }
  return out;
}

const BASE_MODES: readonly StudioThemeOption[] = [
  { id: "dark", name: "HorizonCode Dark", appearance: "dark", detail: "default dark canvas", source: "builtin" },
  { id: "light", name: "HorizonCode Light", appearance: "light", detail: "light slate canvas", source: "builtin" },
  { id: "auto", name: "Auto", appearance: "auto", detail: "match terminal background", source: "builtin" },
  { id: "mono", name: "Monochrome", appearance: "mono", detail: "no 24-bit background fills", source: "builtin" },
];

let activeNamedTheme: string | undefined;
let activeThemeCache: StudioThemeJson | undefined;

export function activeStudioThemeId(): string {
  return activeNamedTheme ?? themeMode();
}

export function setActiveStudioTheme(id: string, opts?: { workspace?: string; home?: string }): boolean {
  const norm = id.trim().toLowerCase();
  if (norm === "dark" || norm === "light" || norm === "auto" || norm === "mono") {
    activeNamedTheme = undefined;
    activeThemeCache = undefined;
    setThemeMode(norm as ThemeMode);
    return true;
  }
  const found = findStudioThemeById(norm, opts);
  if (!found) return false;
  activeNamedTheme = found.id;
  activeThemeCache = found;
  setThemeMode(found.appearance === "light" ? "light" : "dark");
  return true;
}

export function resetActiveStudioTheme(): void {
  activeNamedTheme = undefined;
  activeThemeCache = undefined;
}

export function listStudioThemes(opts?: { workspace?: string; home?: string }): StudioThemeOption[] {
  const custom = loadCustomStudioThemes(opts);
  const byId = new Map<string, StudioThemeOption>();
  for (const base of BASE_MODES) byId.set(base.id, base);
  for (const preset of STUDIO_THEME_PRESETS) {
    byId.set(preset.id, {
      id: preset.id,
      name: preset.name,
      appearance: preset.appearance,
      detail: `${preset.appearance} · ${preset.palette.primary}`,
      source: "preset",
      palette: preset.palette,
    });
  }
  for (const c of custom) {
    byId.set(c.id, {
      id: c.id,
      name: c.name,
      appearance: c.appearance,
      detail: `custom ${c.appearance} · ${c.palette.primary}`,
      source: "custom",
      palette: c.palette,
    });
  }
  return [...byId.values()];
}

export function findStudioThemeById(
  id: string,
  opts?: { workspace?: string; home?: string },
): StudioThemeJson | undefined {
  const norm = id.trim().toLowerCase();
  const custom = loadCustomStudioThemes(opts);
  const hitCustom = custom.find((t) => t.id === norm);
  if (hitCustom) return hitCustom;
  return STUDIO_THEME_PRESETS.find((t) => t.id === norm);
}

/**
 * Resolve active named theme into a 24-bit ANSI palette if a named preset/custom
 * theme is active and color level supports truecolor. Returns `undefined` when
 * a base mode (`dark`/`light`/`auto`/`mono`) or `NO_COLOR` should handle it.
 */
export function resolveNamedStudioPalette(
  env: NodeJS.ProcessEnv = process.env,
  isTTY = true,
  opts?: { workspace?: string; home?: string },
): ResolvedAnsiPalette | undefined {
  const level = detectColorLevel(env, isTTY);
  if (level < 3) return undefined;
  const candidate = activeNamedTheme ?? env.HZ_THEME?.trim().toLowerCase();
  if (!candidate || candidate === "dark" || candidate === "light" || candidate === "auto" || candidate === "mono") {
    return undefined;
  }
  const theme =
    activeThemeCache && activeThemeCache.id === candidate ? activeThemeCache : findStudioThemeById(candidate, opts);
  if (!theme) return undefined;
  // Respect detectTheme fallback only when auto; named themes apply their palette directly.
  void detectTheme;
  return compileStudioTheme(theme);
}
