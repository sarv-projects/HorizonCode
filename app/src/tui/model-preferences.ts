/**
 * model-preferences.ts — Persistent Model Favorites & Recent History (Wave 30)
 *
 * Mirrors HorizonCode's `local.model.favorite()` and `local.model.recent()`
 * (`packages/tui/src/component/dialog-model.tsx`):
 *   - Persists favorite model IDs (`Ctrl+F`) and recently used models (up to 10)
 *     in `<userConfigDir>/model-prefs.json` (0600 permissions).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { withEffectR170BunMutationFenceSync } from "../core/effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "../core/effect-kernel-mutation-route";
import { homeConfigRoot, tryKernelHomeWriteRoute, type HomeWriteRouteOpts } from "../core/home-write-route";
import type { KernelClient } from "../core/kernel-client";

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


/** Shared dedupe/cap cleaning for sync + kernel saves (ruling 1394). */
function cleanModelPreferences(prefs: ModelPreferences): ModelPreferences {
  return {
    favorites: Array.from(new Set(prefs.favorites)),
    recent: Array.from(new Set(prefs.recent)).slice(0, MAX_RECENT),
  };
}

/**
 * Kernel-routed save (ruling 1394, closes 1177 model-prefs OPEN): lands via
 * the OwnerLog `home.write` route. Never throws (bool contract like sync).
 */
export async function saveModelPreferencesViaKernel(
  kernel: KernelClient,
  prefs: ModelPreferences,
  filePath: string = defaultModelPrefsPath(),
  opts: HomeWriteRouteOpts = {},
): Promise<boolean> {
  try {
    const body = JSON.stringify(cleanModelPreferences(prefs), null, 2) + "\n";
    const rel = path.relative(homeConfigRoot(), path.resolve(filePath));
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    const outcome = await tryKernelHomeWriteRoute(
      kernel,
      { relPath: rel, text: body, effectId: `model-prefs-${randomBytes(8).toString("hex")}` },
      opts,
    );
    return outcome.ok;
  } catch {
    return false;
  }
}

/** Kernel-routed favorite toggle (ruling 1394). */
export async function toggleFavoriteModelViaKernel(
  kernel: KernelClient,
  modelId: string,
  filePath: string = defaultModelPrefsPath(),
  opts: HomeWriteRouteOpts = {},
): Promise<{ favorites: string[]; added: boolean }> {
  const prefs = loadModelPreferences(filePath);
  const idx = prefs.favorites.indexOf(modelId);
  let added = false;
  if (idx >= 0) prefs.favorites.splice(idx, 1);
  else { prefs.favorites.unshift(modelId); added = true; }
  await saveModelPreferencesViaKernel(kernel, prefs, filePath, opts);
  return { favorites: prefs.favorites, added };
}

/** Kernel-routed recent record (ruling 1394). */
export async function recordRecentModelViaKernel(
  kernel: KernelClient,
  modelId: string,
  filePath: string = defaultModelPrefsPath(),
  opts: HomeWriteRouteOpts = {},
): Promise<string[]> {
  const prefs = loadModelPreferences(filePath);
  const next = [modelId, ...prefs.recent.filter((id) => id !== modelId)].slice(0, MAX_RECENT);
  prefs.recent = next;
  await saveModelPreferencesViaKernel(kernel, prefs, filePath, opts);
  return next;
}

/** Kernel route registration (ruling 1394): createRuntime registers its kernel. */
let modelPrefsRoute: { kernel: KernelClient; opts: HomeWriteRouteOpts } | undefined;
let modelPrefsWriteChain: Promise<void> = Promise.resolve();

export function setModelPrefsRoute(kernel: KernelClient, _workspace?: string, opts: HomeWriteRouteOpts = {}): void {
  modelPrefsRoute = { kernel, opts };
}

export function clearModelPrefsRouteForTests(): void {
  modelPrefsRoute = undefined;
}

/** Drain pending routed model-prefs writes (tests / shutdown). */
export function flushModelPreferenceWrites(): Promise<void> {
  return modelPrefsWriteChain;
}

function trustedModelPrefsRoute(): { kernel: KernelClient; opts: HomeWriteRouteOpts } | undefined {
  return modelPrefsRoute !== undefined && modelPrefsRoute.kernel.mode === "trusted" && effectHostKernelMode(process.env) !== "off"
    ? modelPrefsRoute
    : undefined;
}
export function saveModelPreferences(prefs: ModelPreferences, filePath = defaultModelPrefsPath()): boolean {
  // Ruling 1394: trusted registered kernel lands via serialized home.write chain.
  const mpRouteNow = trustedModelPrefsRoute();
  if (mpRouteNow !== undefined) {
    const k = mpRouteNow.kernel;
    const routeOpts = mpRouteNow.opts;
    const p = prefs;
    const fp = filePath;
    modelPrefsWriteChain = modelPrefsWriteChain.then(async () => {
      try {
        await saveModelPreferencesViaKernel(k, p, fp, routeOpts);
      } catch {
        /* best effort */
      }
    });
    return true;
  }
  // Ruling 1177: under EffectHost-on refuse ambient Bun home-path write (OwnerLog home route OPEN).
  if (effectHostKernelMode(process.env) !== "off") return false;
  try {
    const clean = cleanModelPreferences(prefs);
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
