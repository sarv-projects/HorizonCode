import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { POLICY_ALLOW_PRINCIPAL } from "../../src/contracts";
import { canonicalJson, sha256Hex } from "../../src/core/canon";
import { checkHumanApprovalPrincipalHonesty, doctorFixSuggestion, type DoctorEnv } from "../../src/core/doctor";
import {
  HUMAN_CRYPTO_PRINCIPAL_ENV,
  assertHumanCryptoSigForMint,
  humanApprovalPrincipalDoctorFixLines,
  humanApprovalPrincipalHonesty,
  humanCryptoPrincipalEnvRequested,
  humanCryptoPrincipalMintEnforcementEnabled,
  humanCryptographicPrincipalVerifierAvailable,
} from "../../src/core/human-approval-principal-honesty";
import { HUMAN_PRINCIPAL_STRICT_ENV } from "../../src/core/human-approval-principal-strict";
import { loadOrCreateHumanKeyPair, signHumanApprovalPayload } from "../../src/core/human-principal-keys";
import { LocalKernel } from "../../src/core/kernel";

const doctorStub = (env: Record<string, string> = {}, home = "/home"): DoctorEnv => ({
  env,
  workspace: "/ws",
  home,
  bunVersion: "1.0.0",
  stdinIsTTY: false,
  stdoutIsTTY: false,
  run: () => ({ ok: false, status: 1, stdout: "", stderr: "" }),
  kernelBinary: undefined,
  platform: "linux",
});

describe("humanApprovalPrincipalHonesty (ruling 712 / 1080)", () => {
  test("posture names session-attested stamps and fd-3 Bun parent", () => {
    const home = mkdtempSync(path.join(tmpdir(), "hz-human-honesty-absent-"));
    try {
      const h = humanApprovalPrincipalHonesty({ HOME: home });
      expect(h.stampIsSessionAttestedOnly).toBe(true);
      expect(h.cryptographicVerifierAvailable).toBe(false);
      expect(h.detail).toContain("session-attested");
      expect(h.detail).toContain("352");
      expect(h.detail).toContain("parent");
      expect(h.detail).not.toMatch(/cryptographic human identity.*proven/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("humanCryptoPrincipalEnvRequested", () => {
    expect(humanCryptoPrincipalEnvRequested({})).toBe(false);
    expect(humanCryptoPrincipalEnvRequested({ [HUMAN_CRYPTO_PRINCIPAL_ENV]: "1" })).toBe(true);
    expect(humanCryptoPrincipalEnvRequested({ [HUMAN_CRYPTO_PRINCIPAL_ENV]: "true" })).toBe(true);
  });

  test("doctor warns by default", () => {
    const home = mkdtempSync(path.join(tmpdir(), "hz-human-honesty-warn-"));
    try {
      const check = checkHumanApprovalPrincipalHonesty(doctorStub({ HOME: home }, home));
      expect(check.id).toBe("guard.human.principal");
      expect(check.status).toBe("warn");
      expect(check.detail).toContain("OPEN");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("doctor fails when crypto flag set without local keypair", () => {
    const home = mkdtempSync(path.join(tmpdir(), "hz-human-honesty-fail-"));
    try {
      const check = checkHumanApprovalPrincipalHonesty(
        doctorStub({ [HUMAN_CRYPTO_PRINCIPAL_ENV]: "1", HOME: home }, home),
      );
      expect(check.status).toBe("fail");
      expect(check.detail).toContain(HUMAN_CRYPTO_PRINCIPAL_ENV);
      expect(humanCryptographicPrincipalVerifierAvailable({ HOME: home })).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("local keypair makes verifier available and crypto flag no longer fails doctor (1080)", () => {
    const home = mkdtempSync(path.join(tmpdir(), "hz-human-honesty-key-"));
    try {
      loadOrCreateHumanKeyPair(home);
      expect(humanCryptographicPrincipalVerifierAvailable({ HOME: home })).toBe(true);
      const h = humanApprovalPrincipalHonesty({
        HOME: home,
        [HUMAN_CRYPTO_PRINCIPAL_ENV]: "1",
      });
      expect(h.cryptographicVerifierAvailable).toBe(true);
      expect(h.detail).toContain("local Ed25519 verifier key present");
      expect(h.detail).toContain("product mint requires humanSig");
      const check = checkHumanApprovalPrincipalHonesty(
        doctorStub({ [HUMAN_CRYPTO_PRINCIPAL_ENV]: "1", HOME: home }, home),
      );
      expect(check.status).toBe("warn");
      expect(check.detail).not.toMatch(/no local cryptographic human-principal keypair/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("crypto mint enforcement refuses unsigned mint and accepts verified humanSig (1082)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "hz-human-crypto-mint-"));
    const stateDir = mkdtempSync(path.join(tmpdir(), "hz-human-crypto-state-"));
    try {
      const pair = loadOrCreateHumanKeyPair(home);
      const env = { HOME: home, [HUMAN_CRYPTO_PRINCIPAL_ENV]: "1" };
      expect(humanCryptoPrincipalMintEnforcementEnabled(env)).toBe(true);
      expect(() =>
        assertHumanCryptoSigForMint(undefined, { kind: "fs.write", target: "a.txt", sessionId: "s1", ttlMs: 1000 }, env),
      ).toThrow(/humanSig/);

      const intentDigest = sha256Hex(canonicalJson({ kind: "fs.write", target: "a.txt", sessionId: "s1" }));
      const signed = signHumanApprovalPayload({
        intentDigest,
        kind: "fs.write",
        target: "a.txt",
        sessionId: "s1",
        ttlMs: 60_000,
        keyPair: pair,
        home,
      });
      expect(() =>
        assertHumanCryptoSigForMint(
          {
            humanSig: signed.humanSig,
            humanPubKeyHex: signed.humanPubKeyHex,
            humanNonce: signed.humanNonce,
            humanIssuedAt: signed.humanIssuedAt,
            intentDigest,
          },
          { kind: "fs.write", target: "a.txt", sessionId: "s1", ttlMs: 60_000 },
          env,
        ),
      ).not.toThrow();

      const kernel = new LocalKernel({ stateDir });
      const prevHome = process.env.HOME;
      const prevCrypto = process.env[HUMAN_CRYPTO_PRINCIPAL_ENV];
      process.env.HOME = home;
      process.env[HUMAN_CRYPTO_PRINCIPAL_ENV] = "1";
      try {
        await expect(kernel.makeLease("fs.write", "a.txt", 60_000, "s1")).rejects.toThrow(/humanSig/);
        const lease = await kernel.makeLease("fs.write", "a.txt", 60_000, "s1", {
          principal: "human",
          humanSig: signed.humanSig,
          humanPubKeyHex: signed.humanPubKeyHex,
          humanNonce: signed.humanNonce,
          humanIssuedAt: signed.humanIssuedAt,
          intentDigest,
        });
        expect(lease.leaseId).toBeTruthy();
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevCrypto === undefined) delete process.env[HUMAN_CRYPTO_PRINCIPAL_ENV];
        else process.env[HUMAN_CRYPTO_PRINCIPAL_ENV] = prevCrypto;
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("doctor --fix guard.human.principal", () => {
    expect(doctorFixSuggestion("guard.human.principal", {})?.some((l) => l.includes(HUMAN_PRINCIPAL_STRICT_ENV))).toBe(
      true,
    );
    const home = mkdtempSync(path.join(tmpdir(), "hz-human-honesty-fix-"));
    try {
      const lines = humanApprovalPrincipalDoctorFixLines({
        [HUMAN_CRYPTO_PRINCIPAL_ENV]: "1",
        HOME: home,
      });
      expect(lines.some((l) => l.includes("unset"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("doctor ok when strict mint gate enabled", () => {
    const home = mkdtempSync(path.join(tmpdir(), "hz-human-honesty-strict-"));
    try {
      const check = checkHumanApprovalPrincipalHonesty(
        doctorStub({ [HUMAN_PRINCIPAL_STRICT_ENV]: "1", HOME: home }, home),
      );
      expect(check.status).toBe("ok");
      expect(check.detail).toContain(HUMAN_PRINCIPAL_STRICT_ENV);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("LocalKernel policy-allow citation stamps principal:policy (1098/1099)", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "hz-policy-principal-state-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-policy-principal-ws-"));
    try {
      writeFileSync(
        path.join(stateDir, "policy.json"),
        JSON.stringify([{ kind: "*", scope: "*", decision: "allow" }]),
      );
      const kernel = new LocalKernel({ stateDir });
      const decision = await kernel.checkGuard(
        { kind: "fs.write", target: path.join(workspace, "note.txt") },
        "workspace",
      );
      expect(decision.decision).toBe("ask");
      expect(decision.leaseId).toBeTruthy();
      expect(decision.principal).toBe(POLICY_ALLOW_PRINCIPAL);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
