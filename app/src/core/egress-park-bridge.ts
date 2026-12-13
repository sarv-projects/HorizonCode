/**
 * egress-park-bridge.ts — TS half of parked-Ask holds (ruling **1296**).
 *
 * The kernel parks an Ask CONNECT behind a stamp file in
 * `<kernel state dir>/egress-park/<id>.json` (ruling 1295) and polls for
 * `<id>.decision`. This bridge watches that directory, surfaces each stamp
 * through the approval handler, and lands the decision atomically
 * (tmp + rename): `allow` releases the tunnel, anything else (decline,
 * handler throw, expiry) denies it. Expired stamps never prompt — the
 * kernel's hold timeout denies them on its own clock.
 *
 * Gating: callers start the bridge only when `HZ_EGRESS_PARK_ASK=1` (the
 * same env the kernel reads); with park off no stamps ever appear.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, watch, type FSWatcher } from "node:fs";
import * as path from "node:path";
import type { ApprovalHandler } from "../contracts";

/** Stamp dir under the kernel state dir (kernel `egress_park_dir` mirror). */
export function egressParkDir(stateDir: string): string {
  return path.join(stateDir, "egress-park");
}

export function egressParkStampPath(stateDir: string, stampId: string): string {
  return path.join(egressParkDir(stateDir), `${stampId}.json`);
}

export function egressParkDecisionPath(stateDir: string, stampId: string): string {
  return path.join(egressParkDir(stateDir), `${stampId}.decision`);
}

export interface EgressParkStamp {
  id: string;
  authority: string;
  expiresAtMs: number;
}

export function parseEgressParkStamp(text: string): EgressParkStamp | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.id !== "string" || rec.id === "") return undefined;
    if (typeof rec.authority !== "string" || rec.authority === "") return undefined;
    if (typeof rec.expiresAtMs !== "number" || !Number.isFinite(rec.expiresAtMs)) return undefined;
    return { id: rec.id, authority: rec.authority, expiresAtMs: rec.expiresAtMs };
  } catch {
    return undefined;
  }
}

export interface EgressParkBridge {
  stop(): void;
}

export interface EgressParkBridgeOptions {
  /** Kernel state dir (the one holding `egress-park/`). */
  stateDir: string;
  approve: ApprovalHandler;
  onNotice?: (message: string) => void;
  /** Poll interval for the portable scan fallback (default 250 ms). */
  pollMs?: number;
  now?: () => number;
}

/**
 * Start watching park stamps and landing decisions. Idempotent per stamp:
 * each id prompts at most once while its stamp exists.
 */
export function startEgressParkBridge(opts: EgressParkBridgeOptions): EgressParkBridge {
  const dir = egressParkDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const seen = new Set<string>();
  let stopped = false;
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* watcher/scan tolerate a missing dir until the kernel creates it */
  }

  const landDecision = (stampId: string, decision: "allow" | "deny"): void => {
    const target = egressParkDecisionPath(opts.stateDir, stampId);
    const tmp = `${target}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, decision, "utf8");
      renameSync(tmp, target);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* best-effort */
      }
    }
  };

  const handleStamp = (stampId: string): void => {
    if (stopped || seen.has(stampId)) return;
    const stampPath = egressParkStampPath(opts.stateDir, stampId);
    let text: string;
    try {
      text = readFileSync(stampPath, "utf8");
    } catch {
      return; // kernel already cleaned it up
    }
    const stamp = parseEgressParkStamp(text);
    if (stamp === undefined) return;
    if (stamp.expiresAtMs <= now()) {
      seen.add(stampId);
      return; // kernel timeout denies on its own clock; never prompt late
    }
    seen.add(stampId);
    void (async () => {
      let approved = false;
      try {
        approved = await opts.approve({
          title: `Egress CONNECT ${stamp.authority}`,
          detail: `allow outbound CONNECT to ${stamp.authority}? (parked ask)`,
          kind: "net.fetch",
        });
      } catch {
        approved = false;
      }
      if (stopped) return;
      landDecision(stamp.id, approved ? "allow" : "deny");
      opts.onNotice?.(
        `egress park ${stamp.id}: ${approved ? "allowed" : "denied"} ${stamp.authority}`,
      );
    })();
  };

  const scan = (): void => {
    if (stopped) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    const live = new Set<string>();
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      live.add(id);
      handleStamp(id);
    }
    // Forget settled ids so a future stamp reusing the id can prompt again.
    for (const id of [...seen]) {
      if (!live.has(id)) seen.delete(id);
    }
  };

  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dir, { recursive: false }, () => scan());
    watcher.on?.("error", () => {
      /* poll fallback below still runs */
    });
  } catch {
    watcher = undefined;
  }
  const timer = setInterval(scan, opts.pollMs ?? 250);
  (timer as { unref?: () => void }).unref?.();
  scan();

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
      try {
        watcher?.close();
      } catch {
        /* already closed */
      }
    },
  };
}

export function egressParkAskEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.HZ_EGRESS_PARK_ASK ?? "").trim();
  return raw === "1" || raw.toLowerCase() === "true";
}
