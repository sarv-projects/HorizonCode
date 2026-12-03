import { describe, expect, test } from "bun:test";
import { createDialogStack } from "../../src/tui/dialog-stack";
import { createLeaderKeybindMachine, LEADER_DEFAULT } from "../../src/tui/leader-keybind";
import {
  applyReasoningEffort,
  currentReasoningEffort,
  cycleReasoningEffort,
  formatReasoningEffortNotice,
  parseReasoningEffort,
} from "../../src/tui/variant-picker";

describe("Wave 26 — Composable Dialog Stack, Leader Keybinds & Variant Picker", () => {
  test("DialogStack supports push, replace (model -> connect -> model), submit, and Escape pop", () => {
    const stack = createDialogStack();
    let cancelled = false;
    let submitted: unknown;

    expect(stack.isOpen()).toBe(false);
    stack.push({
      id: "d1",
      kind: "model",
      title: "Model Selector",
      onCancel: () => {
        cancelled = true;
      },
    });
    expect(stack.kinds()).toEqual(["model"]);

    // OpenCode-style replace: model -> connect
    stack.replace({
      id: "d2",
      kind: "connect",
      title: "Connect Provider",
      onResult: (res) => {
        submitted = res;
      },
    });
    expect(stack.size()).toBe(1);
    expect(stack.top()?.kind).toBe("connect");

    stack.submit({ provider: "nvidia" });
    expect(submitted).toEqual({ provider: "nvidia" });
    expect(stack.isOpen()).toBe(false);

    // Push + Escape pops & fires onCancel
    stack.push({
      id: "d3",
      kind: "variant",
      title: "Reasoning Effort",
      onCancel: () => {
        cancelled = true;
      },
    });
    expect(stack.handleKey({ name: "escape" })).toBe(true);
    expect(cancelled).toBe(true);
    expect(stack.isOpen()).toBe(false);
  });

  test("LeaderKeybindMachine handles ctrl+x leader chords, timeout expiry, and direct shortcuts", () => {
    expect(LEADER_DEFAULT).toBe("ctrl+x");
    const kb = createLeaderKeybindMachine({ timeoutMs: 1000 });

    // Direct shortcut
    expect(kb.feed({ name: "p", ctrl: true }, 100)).toBe("command.palette.show");
    expect(kb.feed({ name: "t", ctrl: true }, 110)).toBe("variant.cycle");

    // 2-chord leader sequence: ctrl+x then m -> model.list
    expect(kb.feed({ name: "x", ctrl: true }, 200)).toBe("leader-armed");
    expect(kb.isArmed(500)).toBe(true);
    expect(kb.feed({ name: "m" }, 500)).toBe("model.list");
    expect(kb.isArmed(501)).toBe(false);

    // Expired leader sequence does not fire
    expect(kb.feed({ name: "x", ctrl: true }, 1000)).toBe("leader-armed");
    expect(kb.feed({ name: "m" }, 2501)).toBeNull();
  });

  test("Variant picker cycles, parses, applies, and formats reasoning effort", () => {
    const env: Record<string, string | undefined> = {};
    expect(currentReasoningEffort(env)).toBe("medium");
    expect(cycleReasoningEffort("medium")).toBe("high");
    expect(cycleReasoningEffort("max")).toBe("off");
    expect(parseReasoningEffort("NONE")).toBe("off");
    expect(parseReasoningEffort("HIGH")).toBe("high");
    expect(parseReasoningEffort("invalid")).toBeUndefined();

    applyReasoningEffort("high", env);
    expect(currentReasoningEffort(env)).toBe("high");
    expect(formatReasoningEffortNotice("high")).toContain("reasoning effort → high");
  });
});
