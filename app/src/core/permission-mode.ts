/**
 * permission-mode.ts: the named permission postures (docs/28 ruling on
 * permission modes; reference: HorizonCode default/acceptEdits/plan, HorizonCode
 * approval modes).
 *
 *   default            the kernel guard decides, a human answers asks
 *   plan               writes are staged, not applied; read-only shell allowed
 *   accept-edits       in-workspace non-sensitive fs.write asks are answered yes;
 *                      shell, network, spawn, MCP and outside-workspace writes ask
 *   full-auto          Bounded Autonomy (recommended for long uninterrupted runs):
 *                      in-workspace non-sensitive writes and non-destructive local
 *                      shell commands auto-approve inside the OS sandbox so prompt
 *                      cache stays warm; outside-workspace, sensitive paths, git
 *                      push, network and destructive commands stay guarded
 *   read-only          every fs.write, shell.exec, spawn and mcp.invoke is refused
 *   bypass-permissions Opt-in escape hatch for throwaway containers/CI: auto-approves
 *                      all guard asks while kernel hard deny rules and guardian enforce
 *                      remain active; emits a loud warning and audit receipts
 *
 * The mode is a policy layer ABOVE the kernel guard and can only narrow or
 * auto-answer an ASK: it never produces an allow the guard did not, and a
 * kernel `deny` (including the kernel-state protection) is final and is never
 * even re-asked. The decision functions here are pure; GuardGate (loop.ts)
 * applies them.
 *
 * Source of the starting mode: the `--permission-mode` flag, else the USER
 * config file's `permissionMode`, else `default`. A workspace never supplies
 * one (no workspace file is read for it), and nothing here writes a mode to
 * disk: `/mode` is session-only.
 */

import * as path from "node:path";
import type { GuardAction } from "../contracts";
import { realpathish } from "./paths";
import { isSensitiveRel } from "./sensitive-paths";
import { planModeShellRefusal } from "./command-guard";
export { isSensitiveRel } from "./sensitive-paths";

export type PermissionMode = "default" | "plan" | "accept-edits" | "full-auto" | "read-only" | "bypass-permissions";

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "default",
  "plan",
  "accept-edits",
  "full-auto",
  "read-only",
  "bypass-permissions",
];

/** Narrower posture wins (docs/12 S-46 fork meet); lower = less write capability. */
const PERMISSION_MODE_NARROWNESS: Record<PermissionMode, number> = {
  "read-only": 0,
  plan: 1,
  default: 2,
  "accept-edits": 3,
  "full-auto": 4,
  "bypass-permissions": 5,
};

/** Lattice meet for fork: child posture is never wider than parent or the active mode. */
export function meetPermissionMode(
  parent: PermissionMode | undefined,
  current: PermissionMode | undefined,
): PermissionMode {
  const a = parent ?? "default";
  const b = current ?? "default";
  return PERMISSION_MODE_NARROWNESS[a] <= PERMISSION_MODE_NARROWNESS[b] ? a : b;
}

/** Names/aliases that map to `bypass-permissions` (auto-approves asks while kernel hard denies remain enforced). */
const BYPASS_NAMES: readonly string[] = ["yolo", "bypass", "bypasspermissions", "bypass-permissions", "dangerously-skip-permissions"];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

/** Parse a mode name (case-insensitive; `acceptEdits`, `readonly`, `yolo`, `bypass`, `bypassPermissions` accepted). */
export function parsePermissionMode(value: unknown): PermissionMode | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim().toLowerCase().replace(/_/g, "-");
  if (name === "acceptedits") return "accept-edits";
  if (name === "fullauto" || name === "bounded-autonomy") return "full-auto";
  if (name === "readonly") return "read-only";
  if (BYPASS_NAMES.includes(name)) return "bypass-permissions";
  return isPermissionMode(name) ? name : undefined;
}

/** True when `value` names a bypass-style permission mode alias. */
export function isBypassName(value: unknown): boolean {
  return typeof value === "string" && BYPASS_NAMES.includes(value.trim().toLowerCase().replace(/_/g, "-"));
}

/** Warning text explaining the posture of `bypass-permissions`. */
export const BYPASS_REFUSAL =
  "bypass-permissions: WARNING — all guard asks (writes, edits, shell, network, spawn, MCP) are auto-approved; only kernel hard deny rules and guardian enforce still block";

/** The text for an unknown mode name, naming the valid ones. */
export function permissionModeError(value: unknown): string {
  return `unknown permission mode ${JSON.stringify(String(value ?? ""))}; use one of ${PERMISSION_MODES.join(", ")}`;
}

/**
 * The reason a mode refuses an action outright, or undefined to leave it to
 * the guard. Only read-only refuses; it applies even when the guard would
 * allow (an in-workspace write is "allow" by default policy).
 */
export function modeRefusal(mode: PermissionMode | undefined, action: GuardAction): string | undefined {
  if (mode !== "read-only") return undefined;
  if (action.kind === "fs.write" || action.kind === "shell.exec" || action.kind === "spawn" || action.kind === "mcp.invoke") {
    return `read-only permission mode refuses ${action.kind}`;
  }
  return undefined;
}

/**
 * Whether the mode answers an ASK for `action` with yes. Only accept-edits does,
 * and only for an fs.write whose target `inside` (the caller's symlink-aware
 * workspace test) puts in the workspace and outside repository, harness, CI/hook and manifest files (see SENSITIVE_*).
 * Everything else, shell included, falls through to the human (or a fail-closed
 * deny when there is none).
 */
/** In-workspace, non-sensitive `fs.write` targets accept-edits may auto-answer. */
export function acceptEditsWriteAutoApproves(
  action: GuardAction,
  workspace: string,
  inside: (target: string, workspace: string) => boolean,
): boolean {
  if (action.kind !== "fs.write") return false;
  if (!inside(action.target, workspace)) return false;
  const lexical = path.relative(path.resolve(workspace), path.resolve(workspace, action.target));
  const real = path.relative(realpathish(workspace), realpathish(path.resolve(workspace, action.target)));
  return !isSensitiveRel(lexical) && !isSensitiveRel(real);
}

/**
 * Full-auto shell uses the existing AST-backed plan-mode read-only allowlist.
 * Unknown programs, opaque syntax, writes, command execution and redirects stay
 * guarded; this is intentionally an allowlist rather than a raw-string denylist.
 */
export function fullAutoApproves(
  action: GuardAction,
  workspace: string,
  inside: (target: string, workspace: string) => boolean,
): boolean {
  if (action.kind === "fs.write") {
    return acceptEditsWriteAutoApproves(action, workspace, inside);
  }
  if (action.kind === "fs.read") {
    return inside(action.target, workspace);
  }
  if (action.kind === "shell.exec") {
    if (planModeShellRefusal(action.target) !== undefined) return false;
    // The shell guard is intentionally not a general secret-reader; keep the
    // full-auto path from treating obvious host credential/system paths as
    // ordinary workspace inspection.
    return !/(?:^|[\s"'`])(?:~\/|\$HOME\/|\/(?:etc|proc|sys|root|home)\/)|(?:^|[\\/])\.(?:ssh|aws|azure|gnupg|kube|gcloud)(?:[\\/]|$)|(?:^|[\\/])(?:credentials|id_rsa|id_ed25519|\.env)(?:$|[\s"'`])/i.test(
      action.target,
    );
  }
  if (action.kind === "net.fetch") {
    // Public HTTPS read-only lookups auto-approve in full-auto (kernel egress deny rules + SSRF blocks still apply).
    return /^https:\/\//i.test(action.target);
  }
  // MCP startup is an explicit, configured-server admission (the manager still
  // applies its digest/trust checks). Permit that admission headlessly in
  // full-auto; arbitrary process-spawn actions remain guarded.
  if (action.kind === "spawn") {
    return /^mcp [a-z0-9-]+ [a-f0-9]{64}$/i.test(action.target);
  }
  return false;
}

export function modeAutoApproves(
  mode: PermissionMode | undefined,
  action: GuardAction | undefined,
  workspace: string,
  inside: (target: string, workspace: string) => boolean,
): boolean {
  if (action === undefined) return false;
  if (mode === "bypass-permissions") return true;
  if (mode === "full-auto") return fullAutoApproves(action, workspace, inside);
  if (mode !== "accept-edits") return false;
  return acceptEditsWriteAutoApproves(action, workspace, inside);
}

/** The prompt badge text for a mode (empty for default). */
export function modeBadge(mode: PermissionMode): string {
  switch (mode) {
    case "plan":
      return "PLAN";
    case "accept-edits":
      return "ACCEPT-EDITS";
    case "full-auto":
      return "FULL-AUTO";
    case "read-only":
      return "READ-ONLY";
    case "bypass-permissions":
      return "BYPASS-PERMISSIONS";
    default:
      return "";
  }
}

/** One-line description for /mode and the startup notice. */
export function describeMode(mode: PermissionMode): string {
  switch (mode) {
    case "plan":
      return "plan: writes and edits are staged for review (/changes, /apply, /discard); shell allows read-only commands (command-guard blocks mutating patterns)";
    case "accept-edits":
      return "accept-edits: in-workspace write/edit asks are answered yes (not CI/hook/manifest/shell-rc files); shell and everything else ask as usual";
    case "full-auto":
      return "full-auto: bounded autonomy — in-workspace non-sensitive writes and local non-destructive shell commands auto-approve inside the sandbox so prompt cache stays warm; outside-workspace, sensitive paths, git push, network and destructive commands stay guarded";
    case "read-only":
      return "read-only: every write, shell command and MCP tool call is refused";
    case "bypass-permissions":
      return "bypass-permissions: WARNING — all guard asks (writes, edits, shell, network, spawn, MCP) are auto-approved; only kernel hard deny rules and guardian enforce still block";
    default:
      return "default: the guard decides, you answer asks";
  }
}
