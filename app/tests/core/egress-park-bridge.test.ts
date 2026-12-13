/**
 * egress-park-bridge.test.ts — TS half of parked-Ask holds (ruling **1296**):
 * watch kernel stamps in `<state>/egress-park/`, ask the human via the
 * approval handler, land the decision file the kernel polls.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { ApprovalRequest } from "../../src/contracts";
import { egressParkDecisionPath, startEgressParkBridge } from "../../src/core/egress-park-bridge";
import { cleanupTemps, tempDir } from "./helpers";

afterAll(() => {
  cleanupTemps();
});

async function waitFor(cond: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function writeStamp(stateDir: string, id: string, authority: string, expiresAtMs: number): void {
  const dir = path.join(stateDir, "egress-park");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({ id, authority, expiresAtMs }),
    "utf8",
  );
}

describe("egress park bridge (1296)", () => {
  test("approval lands allow decision; stamp fields reach the prompt", async () => {
    const stateDir = tempDir("hz-park-bridge-allow-");
    const seen: ApprovalRequest[] = [];
    const bridge = startEgressParkBridge({
      stateDir,
      pollMs: 20,
      approve: async (req) => {
        seen.push(req);
        return true;
      },
    });
    try {
      writeStamp(stateDir, "p1", "api.example.com:443", Date.now() + 60_000);
      await waitFor(
        () => existsSync(egressParkDecisionPath(stateDir, "p1")),
        "allow decision file",
      );
      expect(readFileSync(egressParkDecisionPath(stateDir, "p1"), "utf8").trim()).toBe("allow");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.title).toContain("api.example.com:443");
    } finally {
      bridge.stop();
    }
  });

  test("decline and approve-throw both land deny", async () => {
    const stateDir = tempDir("hz-park-bridge-deny-");
    const bridge = startEgressParkBridge({
      stateDir,
      pollMs: 20,
      approve: async () => false,
    });
    try {
      writeStamp(stateDir, "p2", "x.test:443", Date.now() + 60_000);
      await waitFor(() => existsSync(egressParkDecisionPath(stateDir, "p2")), "deny decision");
      expect(readFileSync(egressParkDecisionPath(stateDir, "p2"), "utf8").trim()).toBe("deny");
    } finally {
      bridge.stop();
    }

    const stateDir2 = tempDir("hz-park-bridge-throw-");
    const bridge2 = startEgressParkBridge({
      stateDir: stateDir2,
      pollMs: 20,
      approve: async () => {
        throw new Error("prompt exploded");
      },
    });
    try {
      writeStamp(stateDir2, "p3", "y.test:443", Date.now() + 60_000);
      await waitFor(() => existsSync(egressParkDecisionPath(stateDir2, "p3")), "deny-after-throw");
      expect(readFileSync(egressParkDecisionPath(stateDir2, "p3"), "utf8").trim()).toBe("deny");
    } finally {
      bridge2.stop();
    }
  });

  test("expired and malformed stamps never prompt", async () => {
    const stateDir = tempDir("hz-park-bridge-expired-");
    let calls = 0;
    const bridge = startEgressParkBridge({
      stateDir,
      pollMs: 20,
      approve: async () => {
        calls += 1;
        return true;
      },
    });
    try {
      writeStamp(stateDir, "old1", "z.test:443", Date.now() - 1000);
      const dir = path.join(stateDir, "egress-park");
      writeFileSync(path.join(dir, "broken.json"), "{not json", "utf8");
      await new Promise((r) => setTimeout(r, 300));
      expect(calls).toBe(0);
      expect(existsSync(egressParkDecisionPath(stateDir, "old1"))).toBe(false);
    } finally {
      bridge.stop();
    }
  });

  test("stop() ends bridging", async () => {
    const stateDir = tempDir("hz-park-bridge-stop-");
    const bridge = startEgressParkBridge({
      stateDir,
      pollMs: 20,
      approve: async () => true,
    });
    bridge.stop();
    writeStamp(stateDir, "p9", "late.test:443", Date.now() + 60_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(egressParkDecisionPath(stateDir, "p9"))).toBe(false);
  });
});
