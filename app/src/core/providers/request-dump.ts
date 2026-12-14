/**
 * request-dump.ts — forgecode T-9: HZ_DEBUG_REQUESTS (docs/33 §5.11).
 *
 * Appends one JSON line per outgoing provider request. Secrets are masked; file
 * mode 0600 on create. Workspace config must never enable this.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { sha256Hex } from "../canon";
import { withFileLock } from "../file-lock";
import type { KernelClient } from "../kernel-client";
import * as path from "node:path";
import { maskSecrets } from "../compaction";
import { nowIso } from "../../contracts";
import { withEffectR170BunMutationFenceSyncForStateFile } from "../effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "../effect-kernel-mutation-route";

let noticed = false;

/**
 * Kernel route registration (ruling 1368): set by createRuntime when a
 * KernelClient exists. Checked per-call (mode must be trusted then).
 */
let dumpRoute: { kernel: KernelClient; workspace: string } | undefined;

export function setRequestDumpRoute(kernel: KernelClient, workspace: string): void {
  dumpRoute = { kernel, workspace };
}

export function clearRequestDumpRouteForTests(): void {
  dumpRoute = undefined;
}

async function appendDumpGuarded(
  kernel: KernelClient,
  workspace: string,
  file: string,
  provider: string,
  body: Record<string, unknown>,
): Promise<boolean> {
  const rel = path.relative(path.resolve(workspace), file);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const refused = await admitRequestDumpWrite(file, workspace);
  if (refused !== undefined) {
    process.stderr.write(`hzcode: HZ_DEBUG_REQUESTS refused: ${refused}\n`);
    return false;
  }
  const line =
    JSON.stringify({
      at: nowIso(),
      provider,
      body: JSON.parse(maskSecrets(JSON.stringify(body))),
    }) + "\n";
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  await withFileLock(`${file}.lock`, async () => {
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    const result = await kernel.executeEffect({
      effectId: `request-dump-${randomBytes(8).toString("hex")}`,
      sandboxRoot: workspace,
      dispatch: {
        kind: "fs.write",
        spec: {
          path: rel,
          text: current + line,
          expectedPreimageDigest: existsSync(file) ? sha256Hex(current) : null,
        },
      },
    });
    if (result.verdict !== "settled") {
      throw new Error(`request-dump kernel write not settled (${result.verdict})`);
    }
  });
  return true;
}

function ensureFile(file: string): void {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    appendFileSync(file, "", { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  }
}

/** Under-admission for HZ_DEBUG_REQUESTS JSONL (ruling 612). */
export async function admitRequestDumpWrite(
  file: string,
  workspace: string = path.dirname(path.resolve(file)),
): Promise<string | undefined> {
  const { admitPredsOutWrite } = await import("../preds-writer");
  const refused = await admitPredsOutWrite(file, workspace);
  if (refused === undefined) return undefined;
  return refused
    .replace(/^preds write refused:/, "request-dump refused:")
    .replace(/^preds write denied/, "request-dump denied")
    .replace(/^preds fs\.write requires approval/, "request-dump fs.write requires approval");
}

/** Append one masked request record when HZ_DEBUG_REQUESTS names a writable path. */
export async function maybeDumpProviderRequest(provider: string, body: Record<string, unknown>): Promise<void> {
  const raw = process.env.HZ_DEBUG_REQUESTS;
  if (typeof raw !== "string" || raw.trim() === "") return;
  const file = path.resolve(raw.trim());
  // Ruling 1368: trusted registered kernel lands the append via OwnerLog.
  if (
    dumpRoute !== undefined &&
    dumpRoute.kernel.mode === "trusted" &&
    effectHostKernelMode(process.env) !== "off"
  ) {
    try {
      if (await appendDumpGuarded(dumpRoute.kernel, dumpRoute.workspace, file, provider, body)) {
        if (!noticed) {
          noticed = true;
          process.stderr.write(`hzcode: provider requests logged to ${file} (HZ_DEBUG_REQUESTS)\n`);
        }
      }
    } catch (err) {
      process.stderr.write(`hzcode: HZ_DEBUG_REQUESTS write failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    return;
  }
  // Ruling 1181: under EffectHost-on skip ambient Bun request-dump append.
  if (effectHostKernelMode(process.env) !== "off") return;
  try {
    const refused = await admitRequestDumpWrite(file);
    if (refused !== undefined) {
      process.stderr.write(`hzcode: HZ_DEBUG_REQUESTS refused: ${refused}\n`);
      return;
    }
    // P0-3/1048: Bun R170 fence when HZ_DEBUG_REQUESTS path is under workspace state.
    withEffectR170BunMutationFenceSyncForStateFile(file, () => {
      ensureFile(file);
      const line =
        JSON.stringify({
          at: nowIso(),
          provider,
          body: JSON.parse(maskSecrets(JSON.stringify(body))),
        }) + "\n";
      appendFileSync(file, line, { mode: 0o600 });
    });
    if (!noticed) {
      noticed = true;
      process.stderr.write(`hzcode: provider requests logged to ${file} (HZ_DEBUG_REQUESTS)\n`);
    }
  } catch (err) {
    process.stderr.write(`hzcode: HZ_DEBUG_REQUESTS write failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}
