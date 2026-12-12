/**
 * model-preferences.ts — Persistent Model Favorites & Recent History (Wave 30)
 *
 * Mirrors OpenCode's `local.model.favorite()` and `local.model.recent()`
 * (`packages/tui/src/component/dialog-model.tsx`):
 *   - Persists favorite model IDs (`Ctrl+F`) and recently used models (up to 10)
 *     in `<userConfigDir>/model-prefs.json` (0600 permissions).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withEffectR170BunMutationFenceSync } from "../core/effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "../core/effect-kernel-mutation-route";

export interface ModelPreferences {
  favorites: string[];
  recent: string[];
}

const MAX_RECENT = 10;

export function defaultModelPrefsPath(home = process.env.HOME?.trim() || os.homedir()): string {
  return path.join(home, ".config", "horizon", "model-prefs.json");
}

export function loadModelPreferences(filePath = defaultModelPrefsPath()): ModelPreferences {
  try {
    if (!fs.existsSync(filePath)) return { favorites: [], recent: [] };
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<ModelPreferences>;
    return {
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites.filter((x): x is string => typeof x === "string") : [],
      recent: Array.isArray(parsed.recent) ? parsed.recent.filter((x): x is string => typeof x === "string").slice(0, MAX_RECENT) : [],
    };
  } catch {
    return { favorites: [], recent: [] };
  }
}

export function saveModelPreferences(prefs: ModelPreferences, filePath = defaultModelPrefsPath()): boolean {
  // Ruling 1177: under EffectHost-on refuse ambient Bun home-path write (OwnerLog home route OPEN).
  if (effectHostKernelMode(process.env) !== "off") return false;
  try {
    const clean: ModelPreferences = {
      favorites: Array.from(new Set(prefs.favorites)),
      recent: Array.from(new Set(prefs.recent)).slice(0, MAX_RECENT),
    };
    const body = JSON.stringify(clean, null, 2) + "\n";
    // P0-3/1046: home-keyed fence for ~/.config/horizon model-prefs.json (EffectHost off only).
    const home = path.resolve(filePath.includes(`${path.sep}.config${path.sep}`)
      ? filePath.slice(0, filePath.lastIndexOf(`${path.sep}.config${path.sep}`))
      : path.dirname(path.dirname(path.dirname(filePath))));
    withEffectR170BunMutationFenceSync(home, () => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, body, { mode: 0o600 });
    });
    return true;
  } catch {
    return false;
  }
}

export function toggleFavoriteModel(modelId: string, filePath = defaultModelPrefsPath()): { favorites: string[]; added: boolean } {
  const prefs = loadModelPreferences(filePath);
  const idx = prefs.favorites.indexOf(modelId);
  let added = false;
  if (idx >= 0) {
    prefs.favorites.splice(idx, 1);
  } else {
    prefs.favorites.unshift(modelId);
    added = true;
  }
  saveModelPreferences(prefs, filePath);
  return { favorites: prefs.favorites, added };
}

export function recordRecentModel(modelId: string, filePath = defaultModelPrefsPath()): string[] {
  const prefs = loadModelPreferences(filePath);
  const next = [modelId, ...prefs.recent.filter((id) => id !== modelId)].slice(0, MAX_RECENT);
  prefs.recent = next;
  saveModelPreferences(prefs, filePath);
  return next;
}
