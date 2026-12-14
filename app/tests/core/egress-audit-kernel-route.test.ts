/**
 * egress-audit-kernel-route.test.ts — kernel-routed egress audit append
 * under EffectHost-on (ruling 1379; closes the 1206 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendEgressAuditGuarded,
  startBoundedEgressConnectProxy,
  type BoundedEgressConnectProxy,
} from "../../src/core/egress-connect-proxy";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeEgress = hasRustKernel ? describe : describe.skip;

function connectDenied(port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write("CONNECT denied.test:443 HTTP/1.1\r\nHost: denied.test:443\r\n\r\n");
    });
    socket.once("data", () => { socket.destroy(); resolve(); });
    socket.once("error", reject);
    setTimeout(() => { socket.destroy(); resolve(); }, 2000);
  });
}

describeEgress("egress audit kernel route (ruling 1379)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let proxy: BoundedEgressConnectProxy | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-egress-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    await proxy?.stop().catch(() => undefined);
    proxy = undefined;
    await kernel?.close().catch(() => undefined);
    kernel = undefined;
    restoreEnv(envSnap);
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* Windows handles still open; OS reclaims */
    }
  });

  function startKernel(stateDir?: string): Promise<string> {
    kernel = new KernelClient({
      workspace,
      stateDir: stateDir ?? path.join(workspaceStateDir(workspace), "kernel"),
    });
    return kernel.start();
  }

  test("guarded append lands NDJSON lines in order", async () => {
    expect(await startKernel()).toBe("trusted");
    const file = path.join(workspace, "egress-audit.ndjson");
    const row = { v: 1, ts: "2026-12-15T00:00:00.000Z", event: "connect.request", authority: "a.test:443", decision: "allow", status: 200 };
    await appendEgressAuditGuarded(kernel!, workspace, file, `${JSON.stringify(row)}\n`);
    await appendEgressAuditGuarded(kernel!, workspace, file, `${JSON.stringify({ ...row, authority: "b.test:443" })}\n`);
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.authority)).toEqual(["a.test:443", "b.test:443"]);
  }, 60_000);

  test("bounded proxy with kernel opts audits via kernel; stop drains", async () => {
    expect(await startKernel()).toBe("trusted");
    const auditFile = path.join(workspace, "egress-audit.ndjson");
    proxy = await startBoundedEgressConnectProxy({
      notice: false,
      env: { HZ_EGRESS_PROXY_BIND: "1" },
      auditFile,
      policy: [{ host: "denied.test", decision: "deny" }],
      kernel: kernel!,
      workspace,
    });
    await connectDenied(proxy.port);
    await proxy.stop();
    proxy = undefined;
    expect(existsSync(auditFile)).toBe(true);
    expect(readFileSync(auditFile, "utf8")).toContain("denied.test");
  }, 60_000);

  test("fs.write deny policy: guarded append rejects, no file", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const file = path.join(workspace, "egress-audit.ndjson");
    await expect(appendEgressAuditGuarded(kernel!, workspace, file, "{}\n")).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
  }, 60_000);
});
