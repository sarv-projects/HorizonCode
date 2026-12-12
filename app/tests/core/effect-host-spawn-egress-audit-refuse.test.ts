/**
 * Rulings 1205–1206 — owned-spawn ledger skip + egress audit disk skip under
 * EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import {
  startBoundedEgressConnectProxy,
  type BoundedEgressConnectProxy,
} from "../../src/core/egress-connect-proxy";
import {
  kernelStateDir,
  spawnLedgerPath,
  spawnOwned,
} from "../../src/core/owned-spawn";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];
const proxies: BoundedEgressConnectProxy[] = [];

afterEach(async () => {
  for (const p of proxies.splice(0)) {
    try {
      await p.stop();
    } catch {
      /* */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("spawn-ledger/egress-audit EffectHost skip (rulings 1205–1206)", () => {
  test("spawnOwned skips spawn ledger disk append under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-spawn-eh-");
    dirs.push(workspace);
    const stateDir = kernelStateDir(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const child = await spawnOwned(["true"], {
        cwd: workspace,
        stateDir,
        label: "eh-spawn-ledger-skip",
        longLived: false,
      });
      await child.exited;
      expect(existsSync(spawnLedgerPath(stateDir))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("bounded egress audit skips disk under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-egress-eh-");
    dirs.push(workspace);
    const auditFile = path.join(workspace, "egress-audit.ndjson");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const proxy = await startBoundedEgressConnectProxy({
        notice: false,
        env: { HZ_EGRESS_PROXY_BIND: "1" },
        auditFile,
        policy: [{ host: "denied.test", decision: "deny" }],
      });
      proxies.push(proxy);
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(proxy.port, "127.0.0.1", () => {
          socket.write("CONNECT denied.test:443 HTTP/1.1\r\nHost: denied.test:443\r\n\r\n");
        });
        socket.once("data", () => {
          socket.destroy();
          resolve();
        });
        socket.once("error", reject);
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 2000);
      });
      expect(existsSync(auditFile)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
