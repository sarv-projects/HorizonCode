/**
 * session-preferences.ts — Persistent Session Pins & 2-Press Delete Confirmation (Wave 31)
 *
 * Mirrors OpenCode's `DialogSessionList` (`packages/tui/src/component/dialog-session-list.tsx`):
 *   - Persists pinned session IDs (`Ctrl+F`) in `~/.config/horizon/session-prefs.json` (0600).
 *   - Sorts Pinned sessions first, preserving recency order within groups.
 *   - Implements 2-press delete confirmation (`Ctrl+D` arms, second `Ctrl+D` confirms, move resets).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface SessionPreferences {
  pinned: string[];
  allProjects?: boolean;
}

export function defaultSessionPrefsPath(home = process.env.HOME?.trim() || os.homedir()): string {
  return path.join(home, ".config", "horizon", "session-prefs.json");
}

export function loadSessionPreferences(filePath = defaultSessionPrefsPath()): SessionPreferences {
  try {
    if (!fs.existsSync(filePath)) return { pinned: [], allProjects: false };
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<SessionPreferences>;
    return {
      pinned: Array.isArray(parsed.pinned) ? parsed.pinned.filter((x): x is string => typeof x === "string") : [],
      allProjects: Boolean(parsed.allProjects),
    };
  } catch {
    return { pinned: [], allProjects: false };
  }
}

export function saveSessionPreferences(prefs: SessionPreferences, filePath = defaultSessionPrefsPath()): boolean {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const clean: SessionPreferences = {
      pinned: Array.from(new Set(prefs.pinned)),
      allProjects: Boolean(prefs.allProjects),
    };
    fs.writeFileSync(filePath, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function togglePinnedSession(sessionId: string, filePath = defaultSessionPrefsPath()): { pinned: string[]; isPinned: boolean } {
  const prefs = loadSessionPreferences(filePath);
  const idx = prefs.pinned.indexOf(sessionId);
  let isPinned = false;
  if (idx >= 0) {
    prefs.pinned.splice(idx, 1);
  } else {
    prefs.pinned.unshift(sessionId);
    isPinned = true;
  }
  saveSessionPreferences(prefs, filePath);
  return { pinned: prefs.pinned, isPinned };
}

export function sortSessionsWithPins<T extends { id: string }>(
  sessions: readonly T[],
  pinnedIds: readonly string[],
): T[] {
  const pinOrder = new Map<string, number>(pinnedIds.map((id, i) => [id, i]));
  return [...sessions].sort((a, b) => {
    const pa = pinOrder.get(a.id);
    const pb = pinOrder.get(b.id);
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;
    return 0;
  });
}

export interface DeleteConfirmState {
  armedId(): string | undefined;
  /** First press returns "armed"; second consecutive press on same id returns "confirmed" and clears. */
  pressDelete(sessionId: string): "armed" | "confirmed";
  reset(): void;
}

export function createDeleteConfirmState(): DeleteConfirmState {
  let armed: string | undefined;
  return {
    armedId: () => armed,
    pressDelete(sessionId: string) {
      if (armed === sessionId) {
        armed = undefined;
        return "confirmed";
      }
      armed = sessionId;
      return "armed";
    },
    reset() {
      armed = undefined;
    },
  };
}
