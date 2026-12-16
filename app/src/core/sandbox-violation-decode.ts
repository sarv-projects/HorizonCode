/**
 * sandbox-violation-decode.ts — violation→grant decode (ruling **1281**).
 *
 * HorizonCode's `command::violation::decode` reduced to HZ's sandbox-mode model:
 * given a sandbox denial (mode + capability + target), classify whether a
 * NARROWER grant would lift it, and name that grant. Decode is advisory —
 * it mints nothing, approves nothing, and widens nothing; the escalation
 * still travels through the paired `sandbox_permissions` + justification
 * approval prompt.
 *
 * Pins (HorizonCode dispositions, HZ modes):
 *  - Only `workspace-write` is ever proposed. Decode never proposes
 *    `danger-full-access`, and never proposes a grant the widened mode
 *    would still refuse (outside-workspace writes, protected targets).
 *  - Protected segments (`.git/`, workspace state roots) refuse outright.
 *  - Non-FS capabilities (network/env/process) are not mode-grantable.
 *  - Denials inconsistent with the mode's own grants decode `unknown`.
 */

import {
  escalationHintMarker,
  sandboxDenialMarker,
  type SandboxMode,
} from "../contracts";

export type SandboxCapability = "read" | "write" | "network" | "env" | "process";

export type ViolationDisposition = "grantable" | "refused" | "unknown";

export interface SandboxViolationInput {
  mode: SandboxMode;
  capability: SandboxCapability;
  /** Denied path (fs capabilities) or host/env name; absent = unnamed denial. */
  target?: string;
  workspaceRoot?: string;
}

export interface SandboxViolationDecode {
  mode: SandboxMode;
  disposition: ViolationDisposition;
  capability: SandboxCapability;
  target?: string;
  /** Guard-lease-shaped grant a human approval would mint. Grantable only. */
  grant?: { kind: "fs.write" | "fs.read"; pattern: string };
  /** Paired escalation args (advisory draft; justification is caller-edited). Grantable only. */
  escalation?: { sandbox_permissions: SandboxMode; justification: string };
  reason: string;
}

function normalizeSlashes(p: string): string {
  return p.replaceAll("\\", "/");
}

function isInsideWorkspace(targetNorm: string, rootNorm: string): boolean {
  const root = rootNorm.replace(/\/+$/, "");
  if (root === "") return false;
  return targetNorm === root || targetNorm.startsWith(`${root}/`);
}

function isProtectedTarget(targetNorm: string): boolean {
  return (
    targetNorm.includes("/.git/") ||
    targetNorm.endsWith("/.git") ||
    targetNorm.includes("/.hz/") ||
    targetNorm.includes("/.hzcode/")
  );
}

/** Decode one sandbox denial into its grant disposition (pure). */
export function decodeSandboxViolation(input: SandboxViolationInput): SandboxViolationDecode {
  const { mode, capability } = input;
  const target = input.target !== undefined && input.target !== "" ? input.target : undefined;

  if (mode === "danger-full-access") {
    return {
      mode,
      disposition: "refused",
      capability,
      ...(target !== undefined ? { target } : {}),
      reason: "danger-full-access has no sandbox boundary to widen; the denial came from elsewhere",
    };
  }
  if (capability === "network" || capability === "env" || capability === "process") {
    return {
      mode,
      disposition: "refused",
      capability,
      ...(target !== undefined ? { target } : {}),
      reason: `${capability} access is not granted by sandbox-mode widening (use egress/env policy)`,
    };
  }
  if (target === undefined) {
    return {
      mode,
      disposition: "unknown",
      capability,
      reason: "denial names no target path; cannot bound a grant",
    };
  }

  const targetNorm = normalizeSlashes(target);
  const rootNorm = input.workspaceRoot !== undefined ? normalizeSlashes(input.workspaceRoot) : "";
  const inside = rootNorm !== "" && isInsideWorkspace(targetNorm, rootNorm);

  if (isProtectedTarget(targetNorm)) {
    return {
      mode,
      disposition: "refused",
      capability,
      target,
      reason: "protected target: inside .git/state roots; never grantable by widening",
    };
  }

  if (capability === "read") {
    return {
      mode,
      disposition: "refused",
      capability,
      target,
      reason: inside
        ? "read denial inside the workspace is inconsistent with the mode's read roots"
        : "read widening is not proposed by decode (outside-workspace reads stay refused)",
    };
  }

  // capability === "write"
  if (mode === "read-only" && inside) {
    return {
      mode,
      disposition: "grantable",
      capability,
      target,
      grant: { kind: "fs.write", pattern: target },
      escalation: {
        sandbox_permissions: "workspace-write",
        justification: `write ${target} inside the workspace requires workspace-write for this call`,
      },
      reason: "read-only denies mutation; workspace-write grants writes inside the workspace",
    };
  }
  if (mode === "workspace-write" && inside) {
    return {
      mode,
      disposition: "unknown",
      capability,
      target,
      reason: "workspace-write already permits writes inside the workspace; this denial is inconsistent with the mode",
    };
  }
  return {
    mode,
    disposition: "refused",
    capability,
    target,
    reason: "outside the workspace: workspace-write would still refuse this write, so decode proposes no grant",
  };
}

/**
 * Decode for a SANDBOX_UNAVAILABLE posture (ruling **1286**): confinement
 * cannot be proven on this host, so there is no grant to propose — widening
 * the mode would remove the boundary rather than grant within it. Always
 * `refused`; the kernel's typed reason rides along verbatim.
 */
export function decodeSandboxUnavailable(
  mode: SandboxMode,
  unavailableReason: string,
): SandboxViolationDecode {
  return {
    mode,
    disposition: "refused",
    capability: "write",
    reason:
      `sandbox confinement unavailable (${unavailableReason}); no grant is proposed — ` +
      `widening the mode would remove the boundary, not lift it within policy`,
  };
}

/** Model-facing card: denial marker + (grantable: grant + escalation hint) or refusal reason. */
export function formatSandboxViolationDecode(decode: SandboxViolationDecode): string {
  const lines: string[] = [sandboxDenialMarker(decode.mode)];
  if (decode.disposition === "grantable" && decode.grant !== undefined) {
    lines.push(`grant decode: ${decode.grant.kind} ${decode.grant.pattern}`);
    lines.push(escalationHintMarker("operation"));
  } else {
    lines.push(`grant decode: refused — ${decode.reason}`);
  }
  return lines.join("\n");
}
