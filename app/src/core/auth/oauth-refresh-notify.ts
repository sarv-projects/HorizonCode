/**
 * oauth-refresh-notify.ts — cross-process OAuth store revision broadcast.
 *
 * HorizonCode implementation `oauth-lock.ts` flock pairing: after SQLite commits a token revision,
 * bump a per-provider generation counter (`oauth/<provider>.refresh.gen`, mode
 * 0600) so other hzcode processes can poll and reload without polling SQLite.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { withEffectR170BunMutationFenceSync } from "../effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "../effect-kernel-mutation-route";
import { tryKernelHomeWriteRoute, type HomeWriteRouteOpts } from "../home-write-route";
import type { KernelClient } from "../kernel-client";
import { userConfigDir } from "../paths";

export function oauthRefreshNotifyPath(provider: string, home: string = homedir()): string {
  const safe = provider.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return path.join(userConfigDir(home), "oauth", `${safe}.refresh.gen`);
}

export function readOAuthRefreshGeneration(provider: string, home: string = homedir()): number {
  try {
    const raw = readFileSync(oauthRefreshNotifyPath(provider, home), "utf8").trim();
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Under-admission (ruling 596): Guard `fs.write` on the refresh.gen path before
 * bump. `home` is the admit root.
 */
export async function admitOAuthRefreshNotifyWrite(
  provider: string,
  home: string = homedir(),
): Promise<string | undefined> {
  const { admitPredsOutWrite } = await import("../preds-writer");
  const refused = await admitPredsOutWrite(oauthRefreshNotifyPath(provider, home), home);
  if (refused === undefined) return undefined;
  return refused
    .replace(/^preds write refused:/, "oauth-refresh-notify refused:")
    .replace(/^preds write denied/, "oauth-refresh-notify denied")
    .replace(/^preds fs\.write requires approval/, "oauth-refresh-notify fs.write requires approval");
}

/**
 * Kernel-routed generation bump (ruling **1302**): lands
 * `oauth/<provider>.refresh.gen` through the `home.write` text route.
 * Returns the new generation, or undefined when the route refuses (mirrors
 * the sync bump's refusal semantics — callers treat bump as best-effort).
 */
export async function bumpOAuthRefreshGenerationViaKernel(
  kernel: KernelClient,
  provider: string,
  home: string = homedir(),
  opts: HomeWriteRouteOpts = {},
): Promise<number | undefined> {
  const next = readOAuthRefreshGeneration(provider, home) + 1;
  const safe = provider.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const outcome = await tryKernelHomeWriteRoute(
    kernel,
    {
      relPath: `oauth/${safe}.refresh.gen`,
      text: `${next}\n`,
      effectId: `oauth-refresh-gen-${provider}`,
    },
    opts,
  );
  return outcome.ok ? next : undefined;
}

/** Atomically bump and return the new generation (starts at 1 on first write). */
export async function bumpOAuthRefreshGeneration(
  provider: string,
  home: string = homedir(),
): Promise<number | undefined> {
  // Ruling 1170: under EffectHost-on refuse ambient Bun home-path write (OwnerLog home route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    return undefined;
  }
  const refused = await admitOAuthRefreshNotifyWrite(provider, home);
  if (refused !== undefined) return undefined;
  const resolvedHome = path.resolve(home);
  const file = oauthRefreshNotifyPath(provider, resolvedHome);
  // P0-3/1043: Bun R170 fence keyed on home around oauth refresh.gen bump (EffectHost off only).
  return withEffectR170BunMutationFenceSync(resolvedHome, () => {
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const next = readOAuthRefreshGeneration(provider, resolvedHome) + 1;
    const tmp = `${file}.tmp.${process.pid}`;
    writeFileSync(tmp, `${next}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    return next;
  });
}
