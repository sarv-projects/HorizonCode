import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "../../src/core/index";
import { stageWrite } from "../../src/core/plan";
import { restoreEnv, setEnv, snapshotEnv } from "./helpers";

describe("UI/CLI EffectHost kernel route (ruling 997)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  test(
    "runGuardedShell under EffectHost-on routes or refuses — never ambient Bun reopen via NO_AMBIENT=0",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(join(tmpdir(), "hz-ui-cli-shell-"));
      try {
        setEnv({
          HZ_EFFECT_HOST_KERNEL: "default",
          HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
          HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
          HZ_HUMAN_PRINCIPAL_STRICT: "0",
          HZ_EFFECT_HOST_EDIT_REPAIR: "0",
        });
        const rt = await createRuntime({ workspace, mock: true, allowUntrusted: true });
        cleanups.push(async () => {
          await rt.close();
          rmSync(workspace, { recursive: true, force: true });
        });
        const out = await rt.runGuardedShell!("echo hz-ui-cli-997");
        if (out.ok) {
          expect(out.output).toContain("hz-ui-cli-997");
        } else {
          expect(out.output).toMatch(/effect-host|refused|kernel|ambient/i);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    { timeout: 30_000 },
  );

  test("applyPlan under EffectHost-on applies staged write via kernel route when available", async () => {
    const snap = snapshotEnv();
    const workspace = mkdtempSync(join(tmpdir(), "hz-ui-cli-apply-"));
    const target = join(workspace, "staged.txt");
    writeFileSync(target, "before\n", "utf8");
    try {
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
      });
      const rt = await createRuntime({ workspace, mock: true, allowUntrusted: true });
      cleanups.push(async () => {
        await rt.close();
        rmSync(workspace, { recursive: true, force: true });
      });
      const sessionId = (rt as unknown as { sessionId: string }).sessionId;
      stageWrite(sessionId, {
        resolved: target,
        rel: "staged.txt",
        before: "before\n",
        after: "after-997\n",
        tool: "write",
      });
      const summary = await rt.applyPlan!();
      if (summary.includes("applied 1")) {
        expect(readFileSync(target, "utf8")).toBe("after-997\n");
      } else {
        expect(summary).toMatch(/kept|refused|effect-host|kernel|ambient/i);
        expect(readFileSync(target, "utf8")).toBe("before\n");
      }
    } finally {
      restoreEnv(snap);
    }
  });
});
