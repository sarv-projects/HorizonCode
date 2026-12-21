/**
 * kernel-policy.ts — path containment, policy loading, protected/sensitive-path
 * checks, and lease/grant matching shared by LocalKernel and KernelClient.
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import * as path from "node:path";
import type { GuardAction, GuardKind, Lease, PolicyRule, PolicyScope } from "../contracts";
import { DEFAULT_POLICY, HUMAN_APPROVAL_PRINCIPAL } from "../contracts";
import { errorMessage, isFileGone } from "./kernel-receipts";
import { ownerVisibleToSession } from "./human-approval-principal";
import { isSensitiveKernelPath } from "./sensitive-paths";

/** Refuse a symlink walk after this many hops (a loop, or an absurd chain). */
const SYMLINK_HOP_LIMIT = 40;

/** True when `target` (absolute) is not inside `root` (absolute). */
export function escapesRoot(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const r = platform === "win32" ? root.toLowerCase() : root;
  const t = platform === "win32" ? target.toLowerCase() : target;
  const rel = path.relative(r, t);
  return rel !== "" && (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

/**
 * Resolve `target` to where it lexically lands, walking every path component
 * and replacing each symlink with its target WITHOUT requiring any target to
 * exist: a dangling link resolves to what a write through it would actually
 * create (the confirmed kernel-state bypass was exactly a dangling link whose
 * realpath failed and whose own spelling was used instead). Relative link
 * targets resolve against the link's own directory; `..` is applied after each
 * hop and never rises above the root. Returns undefined when the walk cannot
 * be completed (a loop beyond the hop limit, an unreadable component) — every
 * caller must fail closed on undefined.
 *
 * This lives here, in the kernel client, so the protection rule and the walk it
 * depends on share one module: `loop.ts` re-exports both for its callers, and
 * no import cycle runs through the tool registry.
 */
export function resolveSymlinkChain(target: string): string | undefined {
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  let out = root;
  const pending: string[] = absolute
    .slice(root.length)
    .split(/[\\/]+/)
    .filter((part) => part !== "");
  let hops = 0;
  while (pending.length > 0) {
    const name = pending.shift() as string;
    if (name === "..") {
      const parent = path.dirname(out);
      out = parent === out ? out : parent;
      continue;
    }
    const candidate = path.join(out, name);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        out = candidate; // not created yet: the rest of the path is lexical
        continue;
      }
      return undefined; // unreadable component: fail closed
    }
    if (!stat.isSymbolicLink()) {
      out = candidate;
      continue;
    }
    hops += 1;
    if (hops > SYMLINK_HOP_LIMIT) return undefined; // a link loop
    let link: string;
    try {
      link = readlinkSync(candidate);
    } catch {
      return undefined;
    }
    if (path.isAbsolute(link)) {
      // An absolute target restarts the walk at the filesystem root.
      const targetRoot = path.parse(link).root;
      out = targetRoot;
      pending.unshift(...link.slice(targetRoot.length).split(/[\\/]+/).filter((part) => part !== ""));
    } else {
      pending.unshift(...link.split(/[\\/]+/).filter((part) => part !== ""));
    }
  }
  return out;
}

/**
 * True when `target` resolves inside `root`; `undefined` when either walk
 * cannot complete. Protected-path callers must treat `undefined` as a refusal
 * (fail closed); scope classification treats it as outside.
 */
export function resolvedInside(
  target: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean | undefined {
  const resolvedTarget = resolveSymlinkChain(target);
  const resolvedRoot = resolveSymlinkChain(root);
  if (resolvedTarget === undefined || resolvedRoot === undefined) return undefined;
  const cmpTarget = platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const cmpRoot = platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  if (cmpTarget === cmpRoot) return true;
  return !escapesRoot(cmpRoot, cmpTarget, platform);
}

export const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * D-5: independent re-read of captured stream bytes through a temp file.
 * `undefined` means the round trip was unavailable, so the caller reports a
 * single observation rather than pretending to have compared two.
 */
/** Best-effort removal of the one-shot Windows launch credential. */

export function patternMatches(pattern: string, target: string): boolean {
  const p = typeof pattern === "string" ? pattern : "";
  const t = typeof target === "string" ? target : "";
  if (p.endsWith("*")) return t.startsWith(p.slice(0, -1));
  return t === p;
}

/**
 * The action kinds the guard vocabulary knows (guard.rs::KNOWN_KINDS). A check
 * for anything else is refused before evaluation: the structural state-dir rule
 * is keyed to the exact mutating kind, so an unrecognised spelling must never
 * reach the policy as an unknown rule. Keep in step with contracts' GuardKind.
 */
export const KNOWN_GUARD_KINDS = ["fs.read", "fs.write", "shell.exec", "net.fetch", "spawn", "mcp.invoke"] as const;

/** The typed refusal for a kind this kernel does not know. */
export function unknownKindRefusal(kind: string): string {
  return `HZ_PRECONDITION_FAILED: unknown action kind ${JSON.stringify(kind)}; known kinds are ${KNOWN_GUARD_KINDS.join(", ")}`;
}

/**
 * A malformed policy.json is a typed refusal (the same marker class as the Rust
 * kernel's `PolicyError`): silently dropping a rule could drop a `deny`.
 */
function policyError(index: number | undefined, detail: string): Error {
  const where = index === undefined ? "policy.json" : `policy.json rule ${index}`;
  return new Error(`HZ_PRECONDITION_FAILED: ${where} is malformed: ${detail}`);
}

function isPolicyRule(value: unknown): value is PolicyRule {
  if (value === null || typeof value !== "object") return false;
  const rule = value as Partial<PolicyRule>;
  const kinds = KNOWN_GUARD_KINDS as readonly string[];
  const kindOk = rule.kind === "*" || (typeof rule.kind === "string" && kinds.includes(rule.kind));
  return (
    kindOk &&
    (rule.scope === "*" || rule.scope === "workspace" || rule.scope === "outside") &&
    (rule.decision === "allow" || rule.decision === "ask" || rule.decision === "deny")
  );
}

/**
 * <state-dir>/policy.json when it exists and parses, otherwise the built-in
 * policy. A present-but-malformed policy throws instead of reducing silently —
 * the fallback refuses to serve it, exactly as the Rust kernel refuses to start
 * on (or answer with) a policy whose rules it cannot trust.
 */
export function loadPolicy(stateDir: string): PolicyRule[] {
  const file = path.join(stateDir, "policy.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (isFileGone(err)) return DEFAULT_POLICY.slice();
    throw policyError(undefined, `cannot be read: ${errorMessage(err)}`);
  }
  // The self-governance surface: a hardlinked policy.json is shared with another
  // name, and a plain (policy-allowed) write through that name would rewrite the
  // policy in place — no path check can see a hard link. Refuse to serve it while
  // more than one link exists; removing the extra link restores service.
  const meta = statSync(file);
  if (typeof meta.nlink === "number" && meta.nlink > 1) {
    throw new Error(
      `HZ_PRECONDITION_FAILED: ${file}: policy.json must have exactly one link (metadata nlink = ${meta.nlink}); refusing to serve a policy another name can rewrite`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw policyError(undefined, `not valid JSON: ${errorMessage(err)}`);
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { rules?: unknown }).rules)
      ? ((parsed as { rules: unknown[] }).rules as unknown[])
      : undefined;
  if (list === undefined) throw policyError(undefined, "expected a JSON array of rules");
  const rules: PolicyRule[] = [];
  list.forEach((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw policyError(index, "expected an object");
    }
    const fields = item as Record<string, unknown>;
    for (const field of ["kind", "scope", "decision"]) {
      if (typeof fields[field] !== "string" || fields[field] === "") {
        throw policyError(index, `missing field \`${field}\``);
      }
    }
    if (!isPolicyRule(item)) throw policyError(index, "unknown kind/scope/decision value");
    rules.push(item);
  });
  return rules;
}

/**
 * Workspace root inferred from a kernel state dir spelling:
 * canonical `…/.hz/state/kernel` or legacy `…/.hzcode/kernel`.
 */
export function workspaceFromKernelStateDir(stateDir: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(stateDir);
  const parent = path.dirname(resolved);
  const parentName = platform === "win32" ? path.basename(parent).toLowerCase() : path.basename(parent);
  if (parentName === "state") {
    return path.dirname(path.dirname(parent));
  }
  return path.dirname(parent);
}

/** Path-like tokens in a shell command (conservative; fail closed on hits). */
function pathTokensInShellCommand(command: string): string[] {
  const out: string[] = [];
  const re = /(?:(?:\.\.?|~)\/|\/|[A-Za-z]:\/|\.hz(?:code)?\/)[^\s;&|<>()'"`]+/gi;
  for (const raw of command.match(re) ?? []) {
    out.push(raw.replace(/\\+$/g, "").replace(/['"]/g, ""));
  }
  return out;
}

/** True when a single shell glob segment (e.g. `k*`, `st?te`, `[k]ernel`) can match `literal`. */
function globSegmentMatches(pattern: string, literal: string, caseInsensitive: boolean): boolean {
  if (!/[*?[\]]/.test(pattern)) {
    return caseInsensitive ? pattern.toLowerCase() === literal.toLowerCase() : pattern === literal;
  }
  let rx = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      rx += ".*";
    } else if (ch === "?") {
      rx += ".";
    } else if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close > i + 1) {
        const cls = pattern.slice(i + 1, close).replace(/^!/, "^");
        rx += `[${cls}]`;
        i = close;
      } else {
        rx += "\\[";
      }
    } else {
      rx += ch.replace(/[.+^${}()|\\]/g, "\\$&");
    }
  }
  rx += "$";
  try {
    return new RegExp(rx, caseInsensitive ? "i" : "").test(literal);
  } catch {
    return true; // fail closed on malformed glob character class
  }
}

/** True when a shell command contains a globbed path referencing `.hz/state/kernel` or `.hzcode/kernel`. */
function shellCommandHasGlobbedKernelState(command: string, caseInsensitive: boolean): boolean {
  if (!/[*?[\]]/.test(command)) return false;
  const tokens = command.split(/[\s;&|<>()`]+/).filter((t) => t !== "");
  for (const rawToken of tokens) {
    const token = rawToken.replace(/['"]/g, "").replace(/\\/g, "/");
    const segs = token.split("/").filter((s) => s !== "");
    for (let i = 0; i < segs.length; i += 1) {
      const s0 = segs[i]!;
      const s1 = segs[i + 1];
      const s2 = segs[i + 2];
      if (s1 === undefined) continue;
      if (globSegmentMatches(s0, ".hz", caseInsensitive)) {
        if (s1 === "**" || s1.includes("**")) return true;
        if (s2 !== undefined && globSegmentMatches(s1, "state", caseInsensitive)) {
          if (s2 === "**" || s2.includes("**") || globSegmentMatches(s2, "kernel", caseInsensitive)) return true;
        }
      }
      if (globSegmentMatches(s0, ".hzcode", caseInsensitive)) {
        if (s1 === "**" || s1.includes("**") || globSegmentMatches(s1, "kernel", caseInsensitive)) return true;
      }
    }
  }
  return false;
}

/** Normalize a path to forward slashes; handle Windows drive paths even on POSIX hosts. */
function normalizePathForCheck(p: string): string {
  const fwd = p.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(fwd)) {
    return path.posix.normalize(fwd).replace(/\/+$/, "");
  }
  return path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
}

/** True when normalized `target` equals or is inside normalized `root`. */
function normalizedPathInside(target: string, root: string, caseInsensitive: boolean): boolean {
  const t = caseInsensitive ? target.toLowerCase() : target;
  const r = caseInsensitive ? root.toLowerCase() : root;
  return t === r || t.startsWith(`${r}/`);
}

/**
 * True when a shell command string names (or resolves into) the kernel state
 * directory. Absolute state-dir substrings, canonical/legacy relative markers,
 * quoted/globbed references, Windows drive paths, and path-like tokens resolved
 * against the workspace are checked. Unresolvable symlink walks count as a hit
 * (fail closed).
 */
export function shellCommandReferencesKernelState(
  command: string,
  stateDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof command !== "string" || command.trim() === "") return false;
  const caseInsensitive = platform === "win32";
  const normalized = command.replace(/\\/g, "/");
  // Strip shell quotes so `".hz/state/kernel"` or `.hz/"state"/kernel` cannot evade substring checks.
  const dequoted = normalized.replace(/['"]/g, "");
  const stateNorm = normalizePathForCheck(stateDir);
  const cmpNorm = caseInsensitive ? normalized.toLowerCase() : normalized;
  const cmpDequoted = caseInsensitive ? dequoted.toLowerCase() : dequoted;
  const cmpState = caseInsensitive ? stateNorm.toLowerCase() : stateNorm;

  if (cmpNorm.includes(cmpState) || cmpDequoted.includes(cmpState)) return true;
  for (const marker of [".hz/state/kernel", ".hzcode/kernel"]) {
    if (cmpNorm.includes(marker) || cmpDequoted.includes(marker)) return true;
  }
  if (shellCommandHasGlobbedKernelState(normalized, caseInsensitive)) return true;

  const isWinDriveState = /^[A-Za-z]:\//.test(stateNorm);
  const workspace = isWinDriveState
    ? stateNorm.replace(/\/(?:\.hz\/state\/kernel|\.hzcode\/kernel)$/i, "")
    : workspaceFromKernelStateDir(stateDir);

  const onNativeWin32 = platform === "win32" && process.platform === "win32";
  for (const source of [normalized, dequoted]) {
    for (const token of pathTokensInShellCommand(source)) {
      if (/^[A-Za-z]:\//.test(token)) {
        const tokenNorm = normalizePathForCheck(token);
        if (normalizedPathInside(tokenNorm, stateNorm, caseInsensitive)) return true;
        if ((!isWinDriveState || onNativeWin32) && resolvedInside(path.resolve(token), stateDir, platform) !== false) {
          return true;
        }
        continue;
      }
      if (isWinDriveState) {
        const joined = token.startsWith("/") ? token : path.posix.normalize(`${workspace}/${token}`);
        if (normalizedPathInside(joined, stateNorm, caseInsensitive)) return true;
        if (onNativeWin32) {
          const absWin = token.startsWith("/") ? path.resolve(token) : path.resolve(workspace, token);
          if (resolvedInside(absWin, stateDir, platform) !== false) return true;
        }
        continue;
      }
      const abs = token.startsWith("/") ? path.resolve(token) : path.resolve(workspace, token);
      if (resolvedInside(abs, stateDir, platform) !== false) return true;
    }
  }
  return false;
}

/**
 * The kernel state directory is structurally protected: no fs.write may target
 * it, and no shell.exec may name it, whatever the policy says (the policy
 * itself lives there — a model able to rewrite it governs itself). The check
 * runs in both transports before any policy or lease evaluation, resolves
 * write targets through symlinks for their deepest existing ancestor (the same
 * resolution the workspace scope uses), and fails closed with the registered
 * wire code HZ_PRECONDITION_FAILED. Returns the refusal message, or undefined
 * when the action is not protected.
 */
/**
 * Mirror of `kernel/src/guard.rs::is_sensitive_write` for the LocalKernel
 * fallback: execution-bearing workspace paths ask even when the policy says
 * allow. Keep the two lists in step; the Rust rule is authoritative when a
 * trusted kernel is present.
 */
export function isSensitiveWriteTarget(target: string): boolean {
  const resolved = resolveSymlinkChain(target);
  if (resolved === undefined) return true; // fail closed on unresolvable symlink chain
  return isSensitiveKernelPath(path.resolve(target)) || isSensitiveKernelPath(resolved);
}

export function protectedPathRefusal(
  action: GuardAction,
  stateDir: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (action === null || typeof action !== "object") return undefined;
  if (action.kind === "fs.write") {
    const target = typeof action.target === "string" ? action.target : "";
    if (target === "") return undefined;
    // Handle Windows drive-letter paths (e.g. C:\... / C:/...) case-insensitively on win32.
    if (platform === "win32" && (/^[A-Za-z]:[\\/]/.test(target) || /^[A-Za-z]:[\\/]/.test(stateDir))) {
      if (normalizedPathInside(normalizePathForCheck(target), normalizePathForCheck(stateDir), true)) {
        return `HZ_PRECONDITION_FAILED: kernel-state-protected: fs.write target ${target} resolves inside the kernel state directory (${stateDir})`;
      }
    }
    // The chain walk resolves dangling links too: a link to `<state>/policy.json`
    // that does not exist yet still lands inside the state dir. An unresolvable
    // walk (a link loop) is a refusal as well — undefined must never widen a write.
    const inside = resolvedInside(path.resolve(target), stateDir, platform);
    if (inside === false) return undefined;
    return `HZ_PRECONDITION_FAILED: kernel-state-protected: fs.write target ${target} resolves inside the kernel state directory (${stateDir})`;
  }
  if (action.kind === "shell.exec") {
    const target = typeof action.target === "string" ? action.target : "";
    if (target === "") return undefined;
    if (!shellCommandReferencesKernelState(target, stateDir, platform)) return undefined;
    return `HZ_PRECONDITION_FAILED: kernel-state-protected: shell.exec command references the kernel state directory (${stateDir})`;
  }
  return undefined;
}

/**
 * `.hz/MEMORY.md` (or legacy `.hzcode/MEMORY.md`) next to the kernel state tree.
 * Writes may proceed only after human ask/lease — never via a bare policy allow.
 */
export function memoryManifestPathForStateDir(stateDir: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(stateDir);
  const parent = path.dirname(resolved);
  const parentName = platform === "win32" ? path.basename(parent).toLowerCase() : path.basename(parent);
  const hzRoot = parentName === "state" ? path.dirname(parent) : parent;
  return path.join(hzRoot, "MEMORY.md");
}

/** True when `action` is an fs.write that targets the workspace MEMORY.md manifest. */
export function isMemoryManifestWrite(action: GuardAction, stateDir: string): boolean {
  if (action === null || typeof action !== "object" || action.kind !== "fs.write") return false;
  const target = typeof action.target === "string" ? action.target : "";
  if (target === "") return false;
  const resolvedTarget = resolveSymlinkChain(target);
  if (resolvedTarget === undefined) return true; // fail closed on unresolvable symlink chain
  const manifest = memoryManifestPathForStateDir(stateDir);
  const resolvedManifestDir = resolveSymlinkChain(path.dirname(manifest));
  if (resolvedManifestDir === undefined) return true;
  const inside = resolvedInside(resolvedTarget, resolvedManifestDir);
  if (inside === undefined) return true;
  if (inside === false) return false;
  return path.basename(resolvedTarget).toLowerCase() === "memory.md";
}

export function leaseActive(lease: Lease, now: number): boolean {
  const expiry = Date.parse(lease?.expiry ?? "");
  return Number.isFinite(expiry) && expiry > now;
}

/**
 * docs/11 L3 reduced form: a lease the guard mints from a grant lives for at
 * most this long, and never past the grant it came from. The Rust kernel's
 * `BOUND_LEASE_MS` is the same number, so both transports agree byte for byte.
 */
export const BOUND_LEASE_MS = 120_000;

/**
 * A lease plus its owner: the session it was minted for. An owner-less lease
 * (the legacy wire shape, and every caller-supplied lease from a client that
 * carries no session id) stays globally consultable; an owned lease only speaks
 * for checks carrying the same session id — a subagent child re-enters approval
 * instead of inheriting its parent's "always" grant (docs/09 R-tools-32).
 */
export interface LeaseMintOpts {
  principal?: typeof HUMAN_APPROVAL_PRINCIPAL;
  humanSig?: string;
  humanPubKeyHex?: string;
  humanNonce?: string;
  humanIssuedAt?: number;
  intentDigest?: string;
}

export interface OwnedLease extends Lease {
  owner?: string;
  humanSig?: string;
  humanPubKeyHex?: string;
  humanNonce?: string;
  humanIssuedAt?: number;
  intentDigest?: string;
}

export function leaseVisibleTo(lease: Lease, sessionId: string | undefined): boolean {
  return ownerVisibleToSession((lease as OwnedLease).owner, sessionId);
}

/** Newest-first active session grant for an exact action (display / hydrate; does not consume). */
export function findActiveSessionGrant(
  grants: Map<string, OwnedLease>,
  action: GuardAction,
  sessionId: string | undefined,
  now: number = Date.now(),
): OwnedLease | undefined {
  return [...grants.values()]
    .reverse()
    .find(
      (candidate) =>
        candidate &&
        candidate.kind === action.kind &&
        leaseActive(candidate, now) &&
        leaseVisibleTo(candidate, sessionId) &&
        patternMatches(candidate.pattern, action.target),
    );
}

export function ruleMatches(rule: PolicyRule, kind: GuardKind, scope: PolicyScope): boolean {
  const kindOk = rule.kind === "*" || rule.kind === kind;
  const scopeOk = rule.scope === "*" || rule.scope === scope;
  return kindOk && scopeOk;
}

