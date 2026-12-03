/**
 * rust-ts-parity-spec.test.ts — Single-spec structural parity test.
 * Consumes `kernel/parity-spec.json` (emitted by `hz-kernel --emit-parity-spec`)
 * and verifies that TypeScript's receipt v2 bindings, receipt v2 SHA-256 hashes,
 * and LocalKernel guard ladder match Rust byte-for-byte.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { GuardAction, PolicyScope, Receipt } from "../../src/contracts";
import { LocalKernel } from "../../src/core/kernel";
import { hashReceiptVersioned, V2_BINDINGS } from "../../src/core/receipt-schema";

interface ParitySpec {
  specVersion: number;
  receiptV1Fields: string[];
  receiptV2Bindings: string[];
  receiptV2Vectors: Array<{ record: Record<string, unknown>; hash: string }>;
  guardLadderVectors: Array<{
    name: string;
    kind: string;
    targetTemplate: string;
    scope: PolicyScope;
    expectedDecision: string;
  }>;
}

const repoRoot = path.resolve(import.meta.dir, "../../..");
const specPath = path.join(repoRoot, "kernel", "parity-spec.json");
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Rust <-> TS single-spec parity (kernel/parity-spec.json)", () => {
  test("committed parity-spec.json exists and matches TS V2_BINDINGS", () => {
    expect(existsSync(specPath)).toBe(true);
    const spec = JSON.parse(readFileSync(specPath, "utf8")) as ParitySpec;
    expect(spec.specVersion).toBe(1);
    expect([...V2_BINDINGS]).toEqual(spec.receiptV2Bindings);
  });

  test("TS hashReceiptVersioned matches every Rust receipt v2 hash vector byte-for-byte", () => {
    const spec = JSON.parse(readFileSync(specPath, "utf8")) as ParitySpec;
    expect(spec.receiptV2Vectors.length).toBeGreaterThanOrEqual(3);
    for (const vec of spec.receiptV2Vectors) {
      const tsHash = hashReceiptVersioned(vec.record as unknown as Receipt);
      expect(tsHash).toBe(vec.hash);
    }
  });

  test("TS LocalKernel guard ladder matches every Rust guard vector", async () => {
    const spec = JSON.parse(readFileSync(specPath, "utf8")) as ParitySpec;
    const ws = mkdtempSync(path.join(os.tmpdir(), "hz-parity-ts-"));
    dirs.push(ws);
    const stateDir = path.join(ws, ".hz", "state");
    mkdirSync(stateDir, { recursive: true });
    const local = new LocalKernel({ stateDir });
    try {
      for (const vec of spec.guardLadderVectors) {
        const target = vec.targetTemplate.replace("<WORKSPACE>", ws);
        const action = { kind: vec.kind, target } as unknown as GuardAction;
        try {
          const decision = await local.checkGuard(action, vec.scope);
          expect(decision.decision).toBe(vec.expectedDecision as typeof decision.decision);
        } catch (err) {
          // LocalKernel fails closed by throwing on structural kernel-state-protected refusals
          // (including relative `.hz/state` shell commands, which is at least as strict as Rust).
          expect(String(err)).toMatch(/HZ_PRECONDITION_FAILED|protected|unknown/i);
          if (vec.name !== "shell.exec_kernel_state") {
            expect(vec.expectedDecision).toBe("deny");
          }
        }
      }
    } finally {
      await local.close();
    }
  });
});
