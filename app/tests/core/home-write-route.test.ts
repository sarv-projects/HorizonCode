/**
 * home-write-route.test.ts — TS half of the home-config OwnerLog route
 * (ruling **1293**): rel validation, guard ask/approve/lease flow, and the
 * `home.write` dispatch (never a caller sandboxRoot).
 */
import { describe, expect, test } from "bun:test";
import type { GuardDecision } from "../../src/contracts";
import { tryKernelHomeWriteRoute, tryKernelHomeWriteRouteBytes } from "../../src/core/home-write-route";
import type { KernelClient } from "../../src/core/kernel-client";

interface FakeKernel {
  kernel: KernelClient;
  calls: {
    checks: Array<{ kind: string; target: string }>;
    leases: Array<{ kind: string; pattern: string }>;
    effects: Array<Record<string, unknown>>;
  };
}

function fakeKernel(decision: GuardDecision, verdict: "settled" | "unknown" = "settled"): FakeKernel {
  const calls: FakeKernel["calls"] = { checks: [], leases: [], effects: [] };
  const kernel = {
    checkGuard: async (action: { kind: string; target: string }) => {
      calls.checks.push(action);
      return decision;
    },
    makeLease: async (kind: string, pattern: string) => {
      calls.leases.push({ kind, pattern });
      return { leaseId: "lease-home-1", kind, pattern, expiry: "2099-01-01T00:00:00.000Z" };
    },
    executeEffect: async (params: Record<string, unknown>) => {
      calls.effects.push(params);
      return {
        verdict,
        effectId: params.effectId,
        phases: ["allow", "execute", "observe"],
        ...(verdict === "settled" ? { contentDigest: "ab".repeat(32), ownerReceiptId: "rcpt-1" } : {}),
      };
    },
  } as unknown as KernelClient;
  return { kernel, calls };
}

describe("tryKernelHomeWriteRoute (1293)", () => {
  test("allow: dispatches home.write with no sandboxRoot and no lease", async () => {
    const { kernel, calls } = fakeKernel({ decision: "allow" });
    const out = await tryKernelHomeWriteRoute(kernel, {
      relPath: "skills/demo/SKILL.md",
      text: "# demo\n",
      effectId: "home-ts-1",
    });
    expect(out?.ok).toBe(true);
    expect(calls.effects).toHaveLength(1);
    const params = calls.effects[0]!;
    expect(params["sandboxRoot"]).toBeUndefined();
    expect(params["dispatch"]).toMatchObject({
      kind: "home.write",
      spec: { path: "skills/demo/SKILL.md", text: "# demo\n" },
    });
    expect(params["leaseId"]).toBeUndefined();
  });

  test("ask + approve mints a lease and passes leaseId", async () => {
    const { kernel, calls } = fakeKernel({ decision: "ask" });
    const out = await tryKernelHomeWriteRoute(
      kernel,
      { relPath: "skills/demo/SKILL.md", text: "x", effectId: "home-ts-2" },
      { approve: async () => true },
    );
    expect(out?.ok).toBe(true);
    expect(calls.leases).toHaveLength(1);
    expect(calls.leases[0]?.kind).toBe("fs.write");
    expect(calls.effects[0]?.["leaseId"]).toBe("lease-home-1");
  });

  test("ask + decline refuses without executing", async () => {
    const { kernel, calls } = fakeKernel({ decision: "ask" });
    const out = await tryKernelHomeWriteRoute(
      kernel,
      { relPath: "skills/demo/SKILL.md", text: "x", effectId: "home-ts-3" },
      { approve: async () => false },
    );
    expect(out?.ok).toBe(false);
    expect(out?.error).toContain("declined");
    expect(calls.effects).toEqual([]);
  });

  test("deny refuses without executing", async () => {
    const { kernel, calls } = fakeKernel({ decision: "deny", reason: "nope" });
    const out = await tryKernelHomeWriteRoute(kernel, {
      relPath: "skills/demo/SKILL.md",
      text: "x",
      effectId: "home-ts-4",
    });
    expect(out?.ok).toBe(false);
    expect(calls.effects).toEqual([]);
    expect(calls.leases).toEqual([]);
  });

  test("traversal and absolute relPaths refuse locally", async () => {
    const { kernel, calls } = fakeKernel({ decision: "allow" });
    for (const relPath of ["../escape.txt", "a/../../escape.txt", "/abs/path.txt", "C:\\abs\\path.txt"]) {
      const out = await tryKernelHomeWriteRoute(kernel, { relPath, text: "x", effectId: "home-ts-5" });
      expect(out?.ok).toBe(false);
      expect(out?.error).toContain("home.write");
    }
    expect(calls.effects).toEqual([]);
  });

  test("bytes variant dispatches spec.bytes with caller preimage digest (1300)", async () => {
    const { kernel, calls } = fakeKernel({ decision: "allow" });
    const bytes = new Uint8Array([0x00, 0xff, 0x10, 0x41]);
    const out = await tryKernelHomeWriteRouteBytes(
      kernel,
      { relPath: "credentials.db", bytes, effectId: "home-bytes-1", expectedPreimageDigest: "cd".repeat(32) },
      {},
    );
    expect(out?.ok).toBe(true);
    const spec = (calls.effects[0]?.dispatch as { spec: Record<string, unknown> }).spec;
    expect(spec.path).toBe("credentials.db");
    expect(spec.bytes).toEqual([0, 255, 16, 65]);
    expect(spec.expectedPreimageDigest).toBe("cd".repeat(32));
    expect(spec.text).toBeUndefined();
  });

  test("unknown verdict surfaces as failure", async () => {
    const { kernel } = fakeKernel({ decision: "allow" }, "unknown");
    const out = await tryKernelHomeWriteRoute(kernel, {
      relPath: "skills/demo/SKILL.md",
      text: "x",
      effectId: "home-ts-6",
    });
    expect(out?.ok).toBe(false);
    expect(out?.error).toContain("unknown");
  });
});
