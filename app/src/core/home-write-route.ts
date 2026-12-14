/**
 * home-write-route.ts — TS half of the home-config OwnerLog route
 * (ruling **1293**).
 *
 * Writes a text file under the user config dir (`userConfigDir()`) through
 * the kernel's `home.write` effect kind: the kernel resolves the root
 * itself (callers never supply a sandboxRoot), settles under the OwnerLog,
 * and returns a receipt. Guard flow mirrors the workspace write route:
 * `guard.check` first; an `ask` goes to the caller's approve callback and,
 * when approved, mints a one-use lease carried on the effect params.
 *
 * This is the write route the previously-refused ambient home writers
 * (skill crystallization, ruling 1185) migrate onto incrementally; it does
 * not by itself change any existing call site.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { ApprovalRequest, GuardAction } from "../contracts";
import { sha256Hex } from "../contracts";
import { guardEffectivelyAllows } from "./guard-g1-wire";
import type { KernelClient } from "./kernel-client";
import { userConfigDir } from "./paths";

/**
 * Root the TS-side preimage/guard reads mirror (ruling 1376): the kernel's
 * `HZ_HOME_CONFIG_DIR` override wins over `userConfigDir()` so both sides
 * address the same file even when `homedir()` was cached at process start
 * (Bun/Linux) before a test mutated `$HOME`.
 */
export function homeConfigRoot(): string {
  const override = process.env.HZ_HOME_CONFIG_DIR?.trim() ?? "";
  return override !== "" ? path.resolve(override) : userConfigDir();
}

export interface HomeWriteRouteArgs {
  /** Workspace-relative-to-config-dir path (no absolute, no `..`). */
  relPath: string;
  text: string;
  effectId: string;
}

export interface HomeWriteRouteOutcome {
  ok: boolean;
  verdict?: "settled" | "unknown";
  contentDigest?: string;
  ownerReceiptId?: string;
  output?: string;
  error?: string;
}

export interface HomeWriteRouteOpts {
  /** Approval callback for guard `ask` (same shape as tool approvals). */
  approve?: (req: ApprovalRequest, action: GuardAction) => Promise<boolean>;
  sessionId?: string;
  leaseTtlMs?: number;
}

function validateRelPath(relPath: string): string | undefined {
  if (typeof relPath !== "string" || relPath.trim() === "") {
    return "home.write relPath must be a non-empty relative path";
  }
  if (path.isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath) || relPath.startsWith("\\\\")) {
    return `home.write relPath must be relative: ${relPath}`;
  }
  const segments = relPath.split(/[\\/]+/);
  if (segments.some((s) => s === "..")) {
    return `home.write relPath must not traverse (..): ${relPath}`;
  }
  return undefined;
}

/**
 * Write `text` to `<userConfigDir>/<relPath>` through the kernel OwnerLog.
 * Returns a typed outcome; never throws for guard/decline/verdict refusals.
 */
export async function tryKernelHomeWriteRoute(
  kernel: KernelClient,
  args: HomeWriteRouteArgs,
  opts: HomeWriteRouteOpts = {},
): Promise<HomeWriteRouteOutcome> {
  const absTarget = path.join(homeConfigRoot(), args.relPath);
  let before: string | null = null;
  let exists = false;
  try {
    exists = existsSync(absTarget);
    if (exists) before = readFileSync(absTarget).toString("utf8");
  } catch {
    before = null;
  }
  return dispatchHomeWrite(
    kernel,
    args.relPath,
    args.effectId,
    { text: args.text },
    before !== null ? sha256Hex(before) : exists ? undefined : null,
    opts,
  );
}

export interface HomeWriteRouteBytesArgs {
  relPath: string;
  bytes: Uint8Array;
  effectId: string;
  /** Pin the preimage by sha256 hex; null asserts missing; absent computes from disk. */
  expectedPreimageDigest?: string | null;
}

/**
 * Write raw `bytes` through the home route (ruling **1300**; kernel spec
 * `bytes` array form). Used by whole-file binary stores (credential db)
 * whose writers mutate a temp copy and land it atomically here.
 */
export async function tryKernelHomeWriteRouteBytes(
  kernel: KernelClient,
  args: HomeWriteRouteBytesArgs,
  opts: HomeWriteRouteOpts = {},
): Promise<HomeWriteRouteOutcome> {
  let digest = args.expectedPreimageDigest;
  if (digest === undefined) {
    const absTarget = path.join(homeConfigRoot(), args.relPath);
    try {
      digest = existsSync(absTarget)
        ? createHash("sha256").update(readFileSync(absTarget)).digest("hex")
        : null;
    } catch {
      digest = undefined;
    }
  }
  return dispatchHomeWrite(
    kernel,
    args.relPath,
    args.effectId,
    { bytes: [...args.bytes] },
    digest,
    opts,
  );
}

async function dispatchHomeWrite(
  kernel: KernelClient,
  relPath: string,
  effectId: string,
  payload: { text: string } | { bytes: number[] },
  expectedPreimageDigest: string | null | undefined,
  opts: HomeWriteRouteOpts,
): Promise<HomeWriteRouteOutcome> {
  const invalid = validateRelPath(relPath);
  if (invalid !== undefined) return { ok: false, error: invalid };

  const absTarget = path.join(homeConfigRoot(), relPath);
  const action: GuardAction = { kind: "fs.write", target: absTarget };

  const decision = await kernel.checkGuard(action, undefined, undefined, opts.sessionId);
  if (decision.decision === "deny") {
    return { ok: false, error: `denied by policy: ${decision.reason ?? "home.write refused"}` };
  }
  let leaseId: string | undefined;
  if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
    const approved =
      opts.approve !== undefined
        ? await opts.approve(
            {
              title: `Write ${relPath}`,
              detail: `home config write (${absTarget})`,
              kind: "fs.write",
            },
            action,
          )
        : false;
    if (!approved) return { ok: false, error: "declined by user (home.write approval)" };
    const lease = await kernel.makeLease(
      "fs.write",
      absTarget,
      opts.leaseTtlMs ?? 120_000,
      opts.sessionId,
    );
    leaseId = lease.leaseId;
  }

  const result = await kernel.executeEffect({
    effectId,
    dispatch: {
      kind: "home.write",
      spec: {
        path: relPath,
        ...payload,
        ...(expectedPreimageDigest !== undefined ? { expectedPreimageDigest } : {}),
      },
    },
    ...(leaseId !== undefined ? { leaseId } : {}),
    ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
  });

  if (result.verdict === "settled") {
    return {
      ok: true,
      verdict: "settled",
      contentDigest: result.contentDigest,
      ownerReceiptId: result.ownerReceiptId,
      output: `home.write settled ${relPath}${result.ownerReceiptId ? ` (receipt ${result.ownerReceiptId})` : ""}`,
    };
  }
  return {
    ok: false,
    verdict: "unknown",
    error: `home.write outcome unknown (verdict ${result.verdict}); verify disk state before retrying`,
  };
}
