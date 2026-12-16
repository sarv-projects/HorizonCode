/**
 * notify.ts — configurable notifications (master toggle, sound/bell, desktop OSC 9,
 * per-event triggers, and minimum turn duration threshold).
 */

import type { NotifyConfig } from "../core/config";
import type { Renderer } from "./render";

export interface NotifyPrefs {
  enabled?: boolean;
  bell?: boolean;
  sound?: boolean;
  desktop?: boolean;
  minMs?: number;
  onTurnComplete?: boolean;
  onApprovalNeeded?: boolean;
  onError?: boolean;
}

export type NotifyEventKind = "turn-complete" | "approval-needed" | "error";

const DEFAULT_MIN_MS = 30_000;

function envBool(val: string | undefined): boolean | undefined {
  if (val === "0" || val === "false") return false;
  if (val === "1" || val === "true") return true;
  return undefined;
}

/** Emit a terminal bell and optional OSC 9 desktop notification for long turns. */
export function bellOnTurnEnd(
  durationMs: number,
  prefs: NotifyPrefs = {},
  write: (c: string) => void = (c) => process.stdout.write(c),
): boolean {
  if (prefs.enabled === false) return false;
  if (prefs.onTurnComplete === false) return false;
  const soundEnabled = (prefs.sound ?? prefs.bell) !== false;
  const desktopEnabled = prefs.desktop === true;
  if (!soundEnabled && !desktopEnabled) return false;
  const min = prefs.minMs ?? DEFAULT_MIN_MS;
  if (!Number.isFinite(durationMs) || durationMs < min) return false;
  let emitted = false;
  try {
    if (soundEnabled) {
      write("\u0007");
      emitted = true;
    }
    if (desktopEnabled) {
      const secs = Math.max(1, Math.round(durationMs / 1000));
      write(`\u001b]9;HorizonCode: turn completed (${secs}s)\u0007`);
      emitted = true;
    }
    return emitted;
  } catch {
    return false;
  }
}

/** Emit a notification for approval-needed or error events (bypasses minMs duration gate). */
export function emitNotifyEvent(
  kind: NotifyEventKind,
  message: string,
  prefs: NotifyPrefs = {},
  write: (c: string) => void = (c) => process.stdout.write(c),
): boolean {
  if (prefs.enabled === false) return false;
  if (kind === "turn-complete" && prefs.onTurnComplete === false) return false;
  if (kind === "approval-needed" && prefs.onApprovalNeeded === false) return false;
  if (kind === "error" && prefs.onError === false) return false;
  const soundEnabled = (prefs.sound ?? prefs.bell) !== false;
  const desktopEnabled = prefs.desktop === true;
  if (!soundEnabled && !desktopEnabled) return false;
  let emitted = false;
  try {
    if (soundEnabled) {
      write("\u0007");
      emitted = true;
    }
    if (desktopEnabled) {
      const clean = message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 140);
      write(`\u001b]9;HorizonCode: ${clean}\u0007`);
      emitted = true;
    }
    return emitted;
  } catch {
    return false;
  }
}

/** Parse user notify prefs from env (overrides file). */
export function notifyPrefsFromEnv(env: Record<string, string | undefined> = process.env): NotifyPrefs {
  const out: NotifyPrefs = {};
  const enabled = envBool(env.HZ_NOTIFY);
  if (enabled !== undefined) out.enabled = enabled;
  const bell = envBool(env.HZ_NOTIFY_BELL);
  if (bell !== undefined) out.bell = bell;
  const sound = envBool(env.HZ_NOTIFY_SOUND);
  if (sound !== undefined) out.sound = sound;
  const desktop = envBool(env.HZ_NOTIFY_DESKTOP);
  if (desktop !== undefined) out.desktop = desktop;
  const minRaw = env.HZ_NOTIFY_MIN_MS;
  if (minRaw !== undefined && minRaw !== "") {
    const minMs = Number(minRaw);
    if (Number.isFinite(minMs)) out.minMs = minMs;
  }
  return out;
}

/** File prefs with env overrides (docs/13 D15). */
export function notifyPrefsMerged(file: NotifyConfig | undefined, env: Record<string, string | undefined> = process.env): NotifyPrefs {
  const soundDefault = file?.sound ?? file?.bell ?? true;
  const prefs: NotifyPrefs = {
    enabled: file?.enabled ?? true,
    bell: file?.bell ?? soundDefault,
    sound: soundDefault,
    desktop: file?.desktop ?? false,
    minMs: file?.minMs ?? DEFAULT_MIN_MS,
    onTurnComplete: file?.onTurnComplete ?? true,
    onApprovalNeeded: file?.onApprovalNeeded ?? true,
    onError: file?.onError ?? true,
  };
  const fromEnv = notifyPrefsFromEnv(env);
  if (fromEnv.bell !== undefined && fromEnv.sound === undefined) {
    fromEnv.sound = fromEnv.bell;
  } else if (fromEnv.sound !== undefined && fromEnv.bell === undefined) {
    fromEnv.bell = fromEnv.sound;
  }
  return { ...prefs, ...fromEnv };
}

export function describeNotifyPrefs(prefs: NotifyPrefs): string {
  const enabled = prefs.enabled === false ? "off" : "on";
  const sound = (prefs.sound ?? prefs.bell) === false ? "off" : "on";
  const desktop = prefs.desktop === true ? "on" : "off";
  const min = prefs.minMs ?? DEFAULT_MIN_MS;
  return `enabled ${enabled}, sound ${sound} (bell ${sound}), desktop ${desktop}, min ${min}ms`;
}

function parseOnOff(raw: string): boolean | undefined {
  if (raw === "on" || raw === "true" || raw === "1") return true;
  if (raw === "off" || raw === "false" || raw === "0") return false;
  return undefined;
}

/**
 * `/notify [on|off | sound on|off | bell on|off | desktop on|off | turn on|off | approval on|off | error on|off | min <ms>]`:
 * show or persist notify prefs (user config).
 */
export function runNotifyCommand(
  arg: string,
  renderer: Renderer,
  current: NotifyConfig | undefined,
  persist: (prefs: NotifyConfig) => void,
): void {
  const trimmed = arg.trim();
  if (trimmed === "") {
    renderer.notice(
      `notify: ${describeNotifyPrefs(notifyPrefsMerged(current))}; /notify on|off, sound on|off, desktop on|off, turn|approval|error on|off, min <ms>`,
    );
    return;
  }
  const lower = trimmed.toLowerCase();
  const next: NotifyConfig = {
    enabled: current?.enabled ?? true,
    bell: current?.bell ?? current?.sound ?? true,
    sound: current?.sound ?? current?.bell ?? true,
    desktop: current?.desktop ?? false,
    minMs: current?.minMs ?? DEFAULT_MIN_MS,
    onTurnComplete: current?.onTurnComplete ?? true,
    onApprovalNeeded: current?.onApprovalNeeded ?? true,
    onError: current?.onError ?? true,
  };
  const directToggle = parseOnOff(lower);
  if (directToggle !== undefined) {
    next.enabled = directToggle;
  } else if (lower.startsWith("bell") || lower.startsWith("sound")) {
    const key = lower.startsWith("bell") ? "bell" : "sound";
    const v = parseOnOff(lower.slice(key.length).trim());
    if (v === undefined) {
      renderer.notice(`usage: /notify ${key} on|off`);
      return;
    }
    next.bell = v;
    next.sound = v;
  } else if (lower.startsWith("desktop")) {
    const v = parseOnOff(lower.slice("desktop".length).trim());
    if (v === undefined) {
      renderer.notice("usage: /notify desktop on|off");
      return;
    }
    next.desktop = v;
  } else if (lower.startsWith("turn")) {
    const v = parseOnOff(lower.slice("turn".length).trim());
    if (v === undefined) {
      renderer.notice("usage: /notify turn on|off");
      return;
    }
    next.onTurnComplete = v;
  } else if (lower.startsWith("approval")) {
    const v = parseOnOff(lower.slice("approval".length).trim());
    if (v === undefined) {
      renderer.notice("usage: /notify approval on|off");
      return;
    }
    next.onApprovalNeeded = v;
  } else if (lower.startsWith("error")) {
    const v = parseOnOff(lower.slice("error".length).trim());
    if (v === undefined) {
      renderer.notice("usage: /notify error on|off");
      return;
    }
    next.onError = v;
  } else if (lower.startsWith("min")) {
    const rest = trimmed.slice("min".length).trim();
    const n = Number(rest);
    if (!Number.isFinite(n) || n < 0) {
      renderer.notice("usage: /notify min <milliseconds>");
      return;
    }
    next.minMs = Math.floor(n);
  } else {
    renderer.notice("usage: /notify [on|off | sound on|off | bell on|off | desktop on|off | turn|approval|error on|off | min <ms>]");
    return;
  }
  try {
    persist(next);
  } catch {
    /* user config may be read-only */
  }
  renderer.notice(`notify saved: ${describeNotifyPrefs(notifyPrefsMerged(next))}`);
}
