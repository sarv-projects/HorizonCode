/**
 * fullscreen-input-history.ts — ↑/↓ prior composer lines for alt-screen input (docs/13 D18 reduced).
 */

import { readFileSync } from "node:fs";

const DEFAULT_LIMIT = 500;

export interface FullscreenInputHistoryState {
  entries: string[];
  /** -1 = editing a fresh line; otherwise index into `entries`. */
  index: number;
  /** Saved draft while browsing history upward. */
  stash: string;
}

export function createFullscreenInputHistory(entries: string[] = []): FullscreenInputHistoryState {
  return { entries: entries.slice(), index: -1, stash: "" };
}

const SENSITIVE_HISTORY_COMMAND_RE =
  /^\/(?:login|secrets?|auth|connect|token|apikey)\b|^\/mcp\s+add\b[^\n]*(?:--token|--key|--secret|--header|--auth)/i;

const SENSITIVE_HISTORY_TOKEN_RE =
  /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,}|(?:ANTHROPIC|OPENAI|GEMINI|AWS_SECRET_ACCESS)_API_KEY\s*=\s*\S+)/;

/** True when a composer line carries credentials or secret-bearing slash commands and must be omitted from history. */
export function shouldSkipHistory(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return true;
  return SENSITIVE_HISTORY_COMMAND_RE.test(trimmed) || SENSITIVE_HISTORY_TOKEN_RE.test(trimmed);
}

export function readHistoryFileEntries(file: string, limit = DEFAULT_LIMIT): string[] {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter((line) => line !== "" && !shouldSkipHistory(line))
      .slice(-limit);
  } catch {
    return [];
  }
}

export function pushFullscreenHistoryEntry(state: FullscreenInputHistoryState, text: string): FullscreenInputHistoryState {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed === "" || shouldSkipHistory(trimmed)) return { ...state, index: -1, stash: "" };
  const entries = state.entries.slice();
  if (entries[entries.length - 1] !== trimmed) entries.push(trimmed);
  while (entries.length > DEFAULT_LIMIT) entries.shift();
  return { entries, index: -1, stash: "" };
}

export function historyNavigateUp(
  state: FullscreenInputHistoryState,
  currentText: string,
): { state: FullscreenInputHistoryState; text: string } {
  if (state.entries.length === 0) return { state, text: currentText };
  if (state.index === -1) {
    const nextIndex = state.entries.length - 1;
    return {
      state: { ...state, index: nextIndex, stash: currentText },
      text: state.entries[nextIndex] ?? currentText,
    };
  }
  if (state.index <= 0) return { state, text: state.entries[0] ?? currentText };
  const nextIndex = state.index - 1;
  return { state: { ...state, index: nextIndex }, text: state.entries[nextIndex] ?? currentText };
}

export function historyNavigateDown(
  state: FullscreenInputHistoryState,
  currentText: string,
): { state: FullscreenInputHistoryState; text: string } {
  if (state.entries.length === 0 || state.index === -1) return { state, text: currentText };
  if (state.index >= state.entries.length - 1) {
    return { state: { ...state, index: -1, stash: "" }, text: state.stash };
  }
  const nextIndex = state.index + 1;
  return { state: { ...state, index: nextIndex }, text: state.entries[nextIndex] ?? currentText };
}
