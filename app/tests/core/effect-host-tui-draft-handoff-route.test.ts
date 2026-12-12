/**
 * Ruling 1178 — saveAbortedComposerDraft / writeTuiHandoff under EffectHost-on
 * route OwnerLog (or refuse); never ambient Bun writeFileSync reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { saveAbortedComposerDraft } from "../../src/tui/composer-draft";
import { writeTuiHandoff } from "../../src/tui/handoff";
import { stateRoot } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("TUI draft/handoff EffectHost OwnerLog (ruling 1178)", () => {
  test(
    "saveAbortedComposerDraft routes or refuses under EffectHost-on",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-draft-eh-");
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
      });
      try {
        const refused = await saveAbortedComposerDraft(workspace, "sess-1", "hello draft");
        const file = path.join(stateRoot(workspace), "composer-aborted-draft-sess-1.json");
        if (refused === undefined) {
          expect(existsSync(file)).toBe(true);
        } else {
          expect(refused).toMatch(/effect-host|refused|kernel|ambient/i);
          expect(existsSync(file)).toBe(false);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );

  test(
    "writeTuiHandoff routes or refuses under EffectHost-on",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-handoff-eh-");
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
      });
      try {
        const refused = await writeTuiHandoff(workspace, {
          sessionId: "sess-2",
          workspace,
          draft: "x",
          mode: "scrollback",
        });
        const file = path.join(stateRoot(workspace), "tui-handoff.json");
        if (refused === undefined) {
          expect(existsSync(file)).toBe(true);
        } else {
          expect(refused).toMatch(/effect-host|refused|kernel|ambient/i);
          expect(existsSync(file)).toBe(false);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
