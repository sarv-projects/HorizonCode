/**
 * onboarding-state.ts — I-8 residual: persist "the first-run onboarding notice
 * has been seen" under the workspace state dir so it is shown ONCE.
 *
 * Layout (docs/03 D12 owner-only): `<workspace state dir>/onboarding.json`,
 * file 0600, parent dir 0700. The state is deliberately small and fail-closed:
 * a missing, corrupt, or wrong-version file means "not seen" (show again),
 * never a crash. `HZ_NO_ONBOARDING=1` is handled by the pure gate in
 * interactive.ts (`needsOnboarding`) — this module only records the seen bit.
 *
 * No dependency on config.ts; pure parse helper for tests.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { newId } from "../contracts";
import { withEffectR170BunMutationFenceSync } from "./effect-r170-bun-mutation-fence";
import {
  effectHostKernelMode,
  tryKernelWriteRoute,
} from "./effect-kernel-mutation-route";
import { effectHostUiCliMutationRefusal } from "./effect-host-posture";
import { KernelClient } from "./kernel";
import { workspaceStateDir } from "./paths";

const isUnix = process.platform !== "win32";
export const ONBOARDING_SEEN_VERSION = 1;
const SEEN_FILE = "onboarding.json";

export interface OnboardingSeenState {
  version: number;
  seen: boolean;
}

/** Absolute path of the persisted seen-once marker for `workspace`. */
export function onboardingSeenFile(workspace: string): string {
  return path.join(workspaceStateDir(workspace), SEEN_FILE);
}

/** Pure: parse persisted bytes; only a matching version with `seen:true` counts. */
export function parseOnboardingSeen(text: string): boolean {
  try {
    const value = JSON.parse(text) as Partial<OnboardingSeenState>;
    return value?.version === ONBOARDING_SEEN_VERSION && value.seen === true;
  } catch {
    return false;
  }
}

/** True when a well-formed seen-once marker exists. Missing/corrupt ⇒ false. */
export function hasSeenOnboarding(workspace: string): boolean {
  try {
    return parseOnboardingSeen(readFileSync(onboardingSeenFile(workspace), "utf8"));
  } catch {
    return false;
  }
}

/**
 * Under-admission (ruling 587): Guard `fs.write` on the onboarding seen marker
 * before persist. Returns an error string on deny/ask/guard failure.
 */
export async function admitOnboardingSeenWrite(workspace: string): Promise<string | undefined> {
  const { admitPredsOutWrite } = await import("./preds-writer");
  const refused = await admitPredsOutWrite(onboardingSeenFile(workspace), workspace);
  if (refused === undefined) return undefined;
  return refused
    .replace(/^preds write refused:/, "onboarding-seen refused:")
    .replace(/^preds write denied/, "onboarding-seen denied")
    .replace(/^preds fs\.write requires approval/, "onboarding-seen fs.write requires approval");
}

/**
 * Persist the seen bit owner-only: 0700 dir, 0600 file (umask-proof via a
 * post-write chmod). Best-effort by contract — a state-dir that cannot be
 * written degrades to "show again next run", never a thrown error. Under-
 * admission (ruling 587): Guard deny/ask skips the write.
 */
export async function markOnboardingSeen(workspace: string): Promise<string | undefined> {
  const refused = await admitOnboardingSeenWrite(workspace);
  if (refused !== undefined) return refused;
  const file = onboardingSeenFile(workspace);
  const dir = path.dirname(file);
  const body = JSON.stringify({ version: ONBOARDING_SEEN_VERSION, seen: true });
  // Ruling 1174: under EffectHost-on prefer OwnerLog fs.write (parity with share/export).
  if (effectHostKernelMode(process.env) !== "off") {
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    } catch {
      /* parent mkdir best effort */
    }
    const rel = path.relative(workspace, file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return "[effect-host-kernel] markOnboardingSeen refused: path outside workspace cannot ambient Bun-write under EffectHost";
    }
    const writeArgs: Record<string, unknown> = { path: rel, content: body };
    const kernel = new KernelClient({ workspace });
    try {
      await kernel.start();
      const routed = await tryKernelWriteRoute(kernel, workspace, "onboarding", newId(), writeArgs);
      if (routed?.result.ok !== true) {
        return (
          effectHostUiCliMutationRefusal("write", writeArgs) ??
          routed?.result.error ??
          routed?.result.output ??
          "[effect-host-kernel] markOnboardingSeen refused: kernel write route unavailable; ambient Bun blocked under EffectHost"
        );
      }
    } finally {
      await kernel.close().catch(() => undefined);
    }
    try {
      if (isUnix) chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
    return undefined;
  }
  // P0-3/1041: Bun R170 fence around onboarding-seen persist (EffectHost off only).
  withEffectR170BunMutationFenceSync(workspace, () => {
    try {
      mkdirSync(dir, { recursive: true });
      if (isUnix) chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
    try {
      writeFileSync(file, body, { encoding: "utf8", mode: 0o600 });
      if (isUnix) chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  });
  return undefined;
}
