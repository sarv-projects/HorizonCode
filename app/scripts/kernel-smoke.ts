import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../src/core/kernel";

const ws = mkdtempSync(path.join(tmpdir(), "hz-smoke-"));
const k = new KernelClient({ workspace: ws });
try {
  const mode = await k.start();
  console.log("mode:", mode);
  console.log("reason:", k.modeReason);
  console.log("diag:", k.diagnosticsTail().slice(-4).join(" | "));
  if (mode === "trusted") {
    const pong = await k.ping();
    console.log("ping:", JSON.stringify(pong));
  }
} finally {
  await k.close();
  try { rmSync(ws, { recursive: true, force: true }); } catch { /* windows handle */ }
}
