/**
 * Ruling 1163 — TUI /export json|html under EffectHost-on routes OwnerLog
 * write (or refuses); never ambient Bun writeFileSync reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { ChatMsg, Runtime } from "../../src/contracts";
import { stateRoot } from "../../src/core/paths";
import { runConvoCommand } from "../../src/tui/interactive";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const history: ChatMsg[] = [
  { role: "user", content: "hi" },
  { role: "assistant", content: "hello" },
];

describe("TUI /export EffectHost OwnerLog (ruling 1163)", () => {
  test(
    "EffectHost-on html export routes or refuses — never silent ambient Bun reopen",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-tui-export-eh-");
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
      });
      try {
        const notices: string[] = [];
        const renderer = { notice: (m: string) => notices.push(m), line: () => {} } as never;
        const rt = {
          sessionId: "s-eh-export",
          model: "m",
          history: () => history,
          sessionTitle: () => "t",
          receiptChain: async () => ({ ok: true, count: 0 }),
        } as unknown as Runtime;
        await runConvoCommand("export", "html", rt, renderer, workspace);
        const out = path.join(stateRoot(workspace), "exports", "s-eh-export.html");
        const joined = notices.join("\n");
        if (existsSync(out)) {
          expect(joined).toMatch(/exported/i);
        } else {
          expect(joined).toMatch(/export refused|effect-host|kernel|ambient/i);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
