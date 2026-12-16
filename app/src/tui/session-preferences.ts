/**
 * session-preferences.ts — Persistent Session Pins & 2-Press Delete Confirmation (Wave 31)
 *
 * Mirrors HorizonCode's `DialogSessionList` (`packages/tui/src/component/dialog-session-list.tsx`):
 *   - Persists pinned session IDs (`Ctrl+F`) in `~/.config/horizon/session-prefs.json` (0600).
 *   - Sorts Pinned sessions first, preserving recency order within groups.
 *   - Implements 2-press delete confirmation (`Ctrl+D` arms, second `Ctrl+D` confirms, move resets).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { withEffectR170BunMutationFenceSync } from "../core/effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "../core/effect-kernel-mutation-route";
import { homeConfigRoot, tryKernelHomeWriteRoute, type HomeWriteRouteOpts } from "../core/home-write-route";
import type { KernelClient } from "../core/kernel-client";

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


/** Shared dedupe cleaning for sync + kernel saves (ruling 1394). */
function cleanSessionPreferences(prefs: SessionPreferences): SessionPreferences {
  return {
    pinned: Array.from(new Set(prefs.pinned)),
    allProjects: Boolean(prefs.allProjects),
  };
}

/**
 * Kernel-routed save (ruling 1394, closes 1177 session-prefs OPEN): lands
 * via the OwnerLog `home.write` route. Never throws (bool like sync).
 */
export async function saveSessionPreferencesViaKernel(
  kernel: KernelClient,
  prefs: SessionPreferences,
  filePath: string = defaultSessionPrefsPath(),
  opts: HomeWriteRouteOpts = {},
): Promise<boolean> {
  try {
    const body = JSON.stringify(cleanSessionPreferences(prefs), null, 2) + "\n";
    const rel = path.relative(homeConfigRoot(), path.resolve(filePath));
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    const outcome = await tryKernelHomeWriteRoute(
      kernel,
      { relPath: rel, text: body, effectId: `session-prefs-${randomBytes(8).toString("hex")}` },
      opts,
    );
    return outcome.ok;
  } catch {
    return false;
  }
}

/** Kernel-routed pin toggle (ruling 1394). */
export async function togglePinnedSessionViaKernel(
  kernel: KernelClient,
  sessionId: string,
  filePath: string = defaultSessionPrefsPath(),
  opts: HomeWriteRouteOpts = {},
): Promise<{ pinned: string[]; isPinned: boolean }> {
  const prefs = loadSessionPreferences(filePath);
  const idx = prefs.pinned.indexOf(sessionId);
  let isPinned = false;
  if (idx >= 0) prefs.pinned.splice(idx, 1);
  else { prefs.pinned.unshift(sessionId); isPinned = true; }
  await saveSessionPreferencesViaKernel(kernel, prefs, filePath, opts);
  return { pinned: prefs.pinned, isPinned };
}

/** Kernel route registration (ruling 1394): createRuntime registers its kernel. */
let sessionPrefsRoute: { kernel: KernelClient; opts: HomeWriteRouteOpts } | undefined;
let sessionPrefsWriteChain: Promise<void> = Promise.resolve();

export function setSessionPrefsRoute(kernel: KernelClient, _workspace?: string, opts: HomeWriteRouteOpts = {}): void {
  sessionPrefsRoute = { kernel, opts };
}

export function clearSessionPrefsRouteForTests(): void {
  sessionPrefsRoute = undefined;
}

/** Drain pending routed session-prefs writes (tests / shutdown). */
export function flushSessionPreferenceWrites(): Promise<void> {
  return sessionPrefsWriteChain;
}

function trustedSessionPrefsRoute(): { kernel: KernelClient; opts: HomeWriteRouteOpts } | undefined {
  return sessionPrefsRoute !== undefined && sessionPrefsRoute.kernel.mode === "trusted" && effectHostKernelMode(process.env) !== "off"
    ? sessionPrefsRoute
    : undefined;
}
export function saveSessionPreferences(prefs: SessionPreferences, filePath = defaultSessionPrefsPath()): boolean {
  // Ruling 1394: trusted registered kernel lands via serialized home.write chain.
  const spRouteNow = trustedSessionPrefsRoute();
  if (spRouteNow !== undefined) {
    const k = spRouteNow.kernel;
    const routeOpts = spRouteNow.opts;
    const p = prefs;
    const fp = filePath;
    sessionPrefsWriteChain = sessionPrefsWriteChain.then(async () => {
      try {
        await saveSessionPreferencesViaKernel(k, p, fp, routeOpts);
      } catch {
        /* best effort */
      }
    });
    return true;
  }
  // Ruling 1177: under EffectHost-on refuse ambient Bun home-path write (OwnerLog home route OPEN).
  if (effectHostKernelMode(process.env) !== "off") return false;
  try {
    const clean = cleanSessionPreferences(prefs);
    const body = JSON.stringify(clean, null, 2) + "\n";
    // P0-3/1046: home-keyed fence for ~/.config/horizon session-prefs.json (EffectHost off only).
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
