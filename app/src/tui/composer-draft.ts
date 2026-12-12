/**
 * composer-draft.ts — stash composer text aborted mid-turn (docs/13 D16 partial).
 *
 * Persists one draft per session under the workspace state root; restored once
 * when the next idle prompt is empty.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { newId } from "../contracts";
import { withEffectR170BunMutationFenceSync } from "../core/effect-r170-bun-mutation-fence";
import {
  effectHostKernelMode,
  tryKernelWriteRoute,
} from "../core/effect-kernel-mutation-route";
import { effectHostUiCliMutationRefusal } from "../core/effect-host-posture";
import { KernelClient } from "../core/kernel";
import { stateRoot } from "../core/paths";

const VERSION = 1 as const;

interface ComposerDraftFile {
  version: typeof VERSION;
  sessionId: string;
  draft: string;
  savedAt: string;
}

function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
}

function draftPath(workspace: string, sessionId: string): string {
  return path.join(stateRoot(workspace), `composer-aborted-draft-${safeSessionId(sessionId)}.json`);
}

/**
 * Under-admission (ruling 586): Guard `fs.write` on the draft path before
 * materialising. Returns an error string on deny/ask/guard failure.
 */
export async function admitComposerDraftWrite(
  workspace: string,
  sessionId: string,
): Promise<string | undefined> {
  const { admitPredsOutWrite } = await import("../core/preds-writer");
  const refused = await admitPredsOutWrite(draftPath(workspace, sessionId), workspace);
  if (refused === undefined) return undefined;
  return refused
    .replace(/^preds write refused:/, "composer-draft refused:")
    .replace(/^preds write denied/, "composer-draft denied")
    .replace(/^preds fs\.write requires approval/, "composer-draft fs.write requires approval");
}

export async function saveAbortedComposerDraft(
  workspace: string,
  sessionId: string,
  draft: string,
): Promise<string | undefined> {
  const text = draft.trimEnd();
  if (text === "") return undefined;
  const refused = await admitComposerDraftWrite(workspace, sessionId);
  if (refused !== undefined) return refused;
  const target = draftPath(workspace, sessionId);
  const payload: ComposerDraftFile = {
    version: VERSION,
    sessionId,
    draft: text,
    savedAt: new Date().toISOString(),
  };
  const body = JSON.stringify(payload) + "\n";
  // Ruling 1178: under EffectHost-on prefer OwnerLog fs.write (parity with onboarding **1174**).
  if (effectHostKernelMode(process.env) !== "off") {
    try {
      if (!existsSync(stateRoot(workspace))) mkdirSync(stateRoot(workspace), { recursive: true });
    } catch {
      /* parent mkdir best effort */
    }
    const rel = path.relative(workspace, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return "[effect-host-kernel] saveAbortedComposerDraft refused: path outside workspace cannot ambient Bun-write under EffectHost";
    }
    const writeArgs: Record<string, unknown> = { path: rel, content: body };
    const kernel = new KernelClient({ workspace });
    try {
      await kernel.start();
      const routed = await tryKernelWriteRoute(kernel, workspace, sessionId, newId(), writeArgs);
      if (routed?.result.ok !== true) {
        return (
          effectHostUiCliMutationRefusal("write", writeArgs) ??
          routed?.result.error ??
          routed?.result.output ??
          "[effect-host-kernel] saveAbortedComposerDraft refused: kernel write route unavailable; ambient Bun blocked under EffectHost"
        );
      }
    } finally {
      await kernel.close().catch(() => undefined);
    }
    return undefined;
  }
  const tmp = target + ".tmp";
  // P0-3/1046: Bun R170 fence around composer draft persist (EffectHost off only).
  withEffectR170BunMutationFenceSync(workspace, () => {
    mkdirSync(stateRoot(workspace), { recursive: true });
    writeFileSync(tmp, body, { mode: 0o600, encoding: "utf8" });
    renameSync(tmp, target);
  });
  return undefined;
}

/** Read and delete the stashed draft (one-shot). */
export function takeAbortedComposerDraft(workspace: string, sessionId: string): string | undefined {
  const target = draftPath(workspace, sessionId);
  let raw: string;
  try {
    raw = readFileSync(target, "utf8");
  } catch {
    return undefined;
  }
  try {
    unlinkSync(target);
  } catch {
    /* best effort */
  }
  try {
    const parsed = JSON.parse(raw) as ComposerDraftFile;
    if (parsed?.version !== VERSION) return undefined;
    if (parsed.sessionId !== sessionId || typeof parsed.draft !== "string") return undefined;
    return parsed.draft;
  } catch {
    return undefined;
  }
}

export function clearAbortedComposerDraft(workspace: string, sessionId: string): void {
  try {
    unlinkSync(draftPath(workspace, sessionId));
  } catch {
    /* none */
  }
}
