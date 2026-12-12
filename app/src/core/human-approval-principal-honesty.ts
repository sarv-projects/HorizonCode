/**
 * Human approval principal honesty (rulings 682, 712, 717, 720, 1080, 1082).
 *
 * `principal:"human"` on held leases/grants is session-attested approval-path
 * attribution — not cryptographic human identity. fd-3 / ruling 352 proves
 * the controlling Bun parent for mint RPCs only; raw lease/grant without that
 * channel is still refused.
 *
 * Ruling 1080: a local Ed25519 keypair under `~/.config/horizon/keys` makes
 * the product verifier available (sign/verify already ship).
 * Ruling 1082: when `HZ_HUMAN_CRYPTO_PRINCIPAL=1` and that key is present,
 * product makeLease/makeGrant require a verifiable humanSig.
 * Ruling 1083: EffectHost-on defaults `HZ_HUMAN_CRYPTO_PRINCIPAL=1` when the
 * env is unset and that key is present (`=0` opts out).
 * Ruling 1084: the same default applies whenever the key is present (EffectHost
 * not required).
 * Ruling 1088: runtime ensures a local keypair then defaults the flag when unset
 * (`=0` opts out).
 * Ruling 1098: policy/allowlist/egress allow citations stamp principal:"policy"
 * (not human/parent; principalVerified false).
 *
 * Never shell-net `enforced`.
 */

import { homedir } from "node:os";
import { HUMAN_APPROVAL_PRINCIPAL, PARENT_CONTROL_PRINCIPAL } from "../contracts";
import { HUMAN_PRINCIPAL_STRICT_ENV, humanPrincipalStrictEnabled } from "./human-approval-principal-strict";
import {
  inspectLocalHumanKey,
  verifyHumanApprovalPayload,
} from "./human-principal-keys";

/** Opt-in flag that requests cryptographic human principal verification. */
export const HUMAN_CRYPTO_PRINCIPAL_ENV = "HZ_HUMAN_CRYPTO_PRINCIPAL";

export type HumanApprovalPrincipalHonesty = {
  /** When true, a local Ed25519 keypair is present for product verify/sign (**1080**). */
  cryptographicVerifierAvailable: boolean;
  /** When true, product makeLease/makeGrant require principal:"human" (Bun layer only). */
  strictMintGateEnabled: boolean;
  /** principal:"human" stamps are session-attested attribution only. */
  stampIsSessionAttestedOnly: true;
  detail: string;
};

export function humanCryptoPrincipalEnvRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[HUMAN_CRYPTO_PRINCIPAL_ENV];
  return raw === "1" || raw === "true";
}

/**
 * True when a non-symlink local human-approval keypair is present so Ed25519
 * verify/sign can back `HZ_HUMAN_CRYPTO_PRINCIPAL` (1080). Does not prove
 * default-on mint enforcement without the crypto flag.
 */
export function humanCryptographicPrincipalVerifierAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  const home = (env.HOME ?? env.USERPROFILE ?? "").trim() || homedir();
  const posture = inspectLocalHumanKey(home);
  return posture.present && !posture.symlink;
}

/** Opt-in crypto mint gate: crypto env + local verifier key (1082). */
export function humanCryptoPrincipalMintEnforcementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return humanCryptoPrincipalEnvRequested(env) && humanCryptographicPrincipalVerifierAvailable(env);
}

/**
 * When crypto mint enforcement is on, refuse lease/grant mint without a
 * verifiable humanSig (1082). Runtime ensures a local key then defaults the
 * flag when unset (1083/1084/1088). Policy-allow citations stamp principal:policy
 * (1098); live MCP push / preview route residuals remain OPEN.
 */
export function assertHumanCryptoSigForMint(
  opts:
    | {
        humanSig?: string;
        humanPubKeyHex?: string;
        humanNonce?: string;
        humanIssuedAt?: number;
        intentDigest?: string;
      }
    | undefined,
  context: { kind: string; target: string; sessionId?: string; ttlMs: number },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!humanCryptoPrincipalMintEnforcementEnabled(env)) return;
  const humanSig = typeof opts?.humanSig === "string" ? opts.humanSig.trim() : "";
  const humanPubKeyHex = typeof opts?.humanPubKeyHex === "string" ? opts.humanPubKeyHex.trim() : "";
  if (humanSig === "" || humanPubKeyHex === "") {
    throw new Error(
      `${HUMAN_CRYPTO_PRINCIPAL_ENV}=1 with local verifier key refuses mint without humanSig/humanPubKeyHex (1082); ` +
        "policy-allow citations stamp principal:policy (1098)",
    );
  }
  const intentDigest = typeof opts?.intentDigest === "string" ? opts.intentDigest.trim() : "";
  const humanNonce = typeof opts?.humanNonce === "string" ? opts.humanNonce.trim() : "";
  const humanIssuedAt = opts?.humanIssuedAt;
  const sessionId = typeof context.sessionId === "string" ? context.sessionId.trim() : "";
  if (
    intentDigest !== "" &&
    humanNonce !== "" &&
    typeof humanIssuedAt === "number" &&
    Number.isFinite(humanIssuedAt) &&
    sessionId !== ""
  ) {
    const ok = verifyHumanApprovalPayload(
      {
        intentDigest,
        kind: context.kind,
        target: context.target,
        sessionId,
        ttlMs: context.ttlMs,
        nonce: humanNonce,
        issuedAt: humanIssuedAt,
      },
      humanPubKeyHex,
      humanSig,
    );
    if (!ok) {
      throw new Error(
        `${HUMAN_CRYPTO_PRINCIPAL_ENV}=1 refused mint: humanSig verification failed (1082)`,
      );
    }
  }
}

export function humanApprovalPrincipalHonesty(env: NodeJS.ProcessEnv = process.env): HumanApprovalPrincipalHonesty {
  const verifier = humanCryptographicPrincipalVerifierAvailable(env);
  const strict = humanPrincipalStrictEnabled(env);
  const base =
    `${HUMAN_APPROVAL_PRINCIPAL} stamps are session-attested approval attribution only (owner human:<sessionId>); ` +
    "fd-3 parent credential (ruling 352) proves controlling Bun parent for mint — not a human; " +
    "raw guard.lease/grant mint without control channel still refused";
  const strictNote = strict
    ? `; ${HUMAN_PRINCIPAL_STRICT_ENV}=1 refuses raw mint without principal:"${HUMAN_APPROVAL_PRINCIPAL}" on Bun and trusted kernel (fd-3 parent mints stamp principal:"${PARENT_CONTROL_PRINCIPAL}" when not strict)`
    : `; trusted-kernel fd-3 parent mints stamp principal:"${PARENT_CONTROL_PRINCIPAL}" (not human) unless approval-path principal:"${HUMAN_APPROVAL_PRINCIPAL}"`;
  const mintEnforce = humanCryptoPrincipalMintEnforcementEnabled(env);
  const cryptoNote = verifier
    ? mintEnforce
      ? "; local Ed25519 verifier key present (1080); product mint requires humanSig when crypto flag set (1082); runtime ensures key then defaults the flag (1083/1084/1088); policy-allow citations stamp principal:policy (1098)"
      : "; local Ed25519 verifier key present (1080) — set HZ_HUMAN_CRYPTO_PRINCIPAL=1 or rely on runtime ensure+default (1082/1088); policy-allow citations stamp principal:policy (1098)"
    : "; local Ed25519 verifier key absent — runtime createRuntime ensure+default may create one (1088)";

  if (humanCryptoPrincipalEnvRequested(env) && !verifier) {
    return {
      cryptographicVerifierAvailable: false,
      strictMintGateEnabled: strict,
      stampIsSessionAttestedOnly: true,
      detail: `${HUMAN_CRYPTO_PRINCIPAL_ENV} is set but no local cryptographic human-principal keypair is available — ${base}${strictNote}${cryptoNote}`,
    };
  }

  if (humanCryptoPrincipalEnvRequested(env) && verifier) {
    return {
      cryptographicVerifierAvailable: true,
      strictMintGateEnabled: strict,
      stampIsSessionAttestedOnly: true,
      detail: `${HUMAN_CRYPTO_PRINCIPAL_ENV}=1 with local verifier key — product mint requires humanSig (1082); ${base}${strictNote}${cryptoNote}`,
    };
  }

  return {
    cryptographicVerifierAvailable: verifier,
    strictMintGateEnabled: strict,
    stampIsSessionAttestedOnly: true,
    detail: `${base}${strictNote}${cryptoNote}`,
  };
}

export function humanApprovalPrincipalDoctorFixLines(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const procEnv = env as NodeJS.ProcessEnv;
  if (humanCryptoPrincipalEnvRequested(procEnv)) {
    if (!humanCryptographicPrincipalVerifierAvailable(procEnv)) {
      return [
        `# ${HUMAN_CRYPTO_PRINCIPAL_ENV} needs a local Ed25519 keypair under ~/.config/horizon/keys, or unset the flag:`,
        `unset ${HUMAN_CRYPTO_PRINCIPAL_ENV}`,
      ];
    }
    return [
      `# Local verifier key present — product mint requires humanSig under ${HUMAN_CRYPTO_PRINCIPAL_ENV}=1 (1082); runtime ensures key then defaults the flag (1083/1084/1088); policy-allow citations stamp principal:policy (1098):`,
      `# unset ${HUMAN_CRYPTO_PRINCIPAL_ENV} or set =0 if you do not intend crypto principal mode`,
    ];
  }
  if (humanPrincipalStrictEnabled(procEnv)) {
    return [
      `# Strict mint gate is on — unset to allow product-layer raw mint (crypto humanSig gate still opt-in via ${HUMAN_CRYPTO_PRINCIPAL_ENV}):`,
      `unset ${HUMAN_PRINCIPAL_STRICT_ENV}`,
    ];
  }
  return [
    "# Opt in to refuse product-layer raw lease/grant mint without approval-path principal:",
    `export ${HUMAN_PRINCIPAL_STRICT_ENV}=1`,
    `# principal:"${HUMAN_APPROVAL_PRINCIPAL}" is attribution only — does not prove cryptographic human identity`,
  ];
}
