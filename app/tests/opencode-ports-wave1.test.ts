import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  formatShutdownPendingReport,
  installSignalAndExitHandlers,
  pendingTeardowns,
  trackTeardown,
} from "../src/core/cli-hygiene";
import { applyNonInteractiveEnv, NON_INTERACTIVE_ENV } from "../src/core/non-interactive-env";
import { fetchWithRetry } from "../src/core/providers/retry";
import {
  isInstalledBinary,
  relocateRetainedImages,
  retainRunningImage,
} from "../src/core/retained-image";
import { SubagentStopTree, subagentDepthReached } from "../src/core/subagent-stop-tree";
import { renderInline } from "../src/tui/markdown";
import { isLikelyInlineMath, renderLatexMath } from "../src/tui/markdown-math";

describe("OpenCode Wave 1 ports", () => {
  test("cli-hygiene: trackTeardown reports stuck labels on second signal & SIGHUP maps to SIGTERM", () => {
    const emitter = new EventEmitter();
    const stderr: string[] = [];
    const forced: number[] = [];
    const disposeStep = trackTeardown("kernel-socket");
    try {
      const pending = pendingTeardowns();
      expect(pending.some((p) => p.label === "kernel-socket")).toBe(true);
      const formatted = formatShutdownPendingReport("test", pending);
      expect(formatted).toContain("kernel-socket");

      const ctrl = installSignalAndExitHandlers({
        target: emitter,
        handleSighup: true,
        deadlineMs: 60_000,
        stderrWrite: (chunk) => stderr.push(chunk),
        forceExit: (code) => forced.push(code),
        exit: () => {},
        onShutdown: () => new Promise(() => {}),
      });
      emitter.emit("SIGHUP");
      expect(ctrl.terminated).toBe(true);
      expect(ctrl.shuttingDown).toBe(true);
      emitter.emit("SIGTERM");
      expect(forced).toEqual([1]);
      expect(stderr.join("")).toContain("kernel-socket");
      ctrl.dispose();
    } finally {
      disposeStep();
    }
  });

  test("non-interactive-env includes OpenCode cargo/pip/gh/color defaults", () => {
    expect(NON_INTERACTIVE_ENV.GH_PAGER).toBe("cat");
    expect(NON_INTERACTIVE_ENV.CARGO_TERM_PROGRESS_WHEN).toBe("never");
    expect(NON_INTERACTIVE_ENV.PIP_PROGRESS_BAR).toBe("off");
    expect(NON_INTERACTIVE_ENV.NO_COLOR).toBe("1");
    const env = applyNonInteractiveEnv({ GH_PAGER: "less" });
    expect(env.GH_PAGER).toBe("less");
    expect(env.CARGO_TERM_PROGRESS_WHEN).toBe("never");
  });

  test("retry.ts uses extractRetryHintMs fallback when Retry-After header is absent", async () => {
    let calls = 0;
    const delays: number[] = [];
    const res = await fetchWithRetry(
      "https://example.test/v1/chat",
      { method: "POST" },
      {
        attempts: 2,
        baseDelayMs: 50,
        maxDelayMs: 5_000,
        onRetry: (info) => delays.push(info.delayMs),
        fetch: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response(JSON.stringify({ error: { message: "Please retry after 120ms" } }), {
              status: 429,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("ok", { status: 200 });
        },
      },
    );
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(delays).toEqual([120]);
  });

  test("retained-image creates hard link on win32, sweeps dead PIDs, and relocates cleanly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hz-retained-"));
    try {
      const fakeExe = path.join(tmp, "hzcode.exe");
      const cacheDir = path.join(tmp, "cache");
      const moveDir = path.join(tmp, "moved");
      fs.writeFileSync(fakeExe, "binary-stub");
      fs.mkdirSync(cacheDir, { recursive: true });
      const stale = path.join(cacheDir, "hzcode-service-999999-deadbeef.exe");
      fs.writeFileSync(stale, "stale");

      const handle = retainRunningImage(cacheDir, "service", {
        platform: "win32",
        execPath: fakeExe,
        pid: 424242,
        pidAlive: () => false,
      });
      expect(fs.existsSync(stale)).toBe(false);
      expect(handle.linkPath).toBeDefined();
      expect(fs.existsSync(handle.linkPath!)).toBe(true);

      const moved = relocateRetainedImages(cacheDir, moveDir);
      expect(moved).toBe(1);
      handle.dispose();
      expect(isInstalledBinary(tmp, path.join(tmp, ".hzcode", "bin", "hzcode.exe"))).toBe(true);
      expect(isInstalledBinary(tmp, "C:\\Program Files\\nodejs\\node.exe")).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("subagent-stop-tree stops parent and nested descendants and enforces depth limit", async () => {
    const children = new Map<string, string[]>([
      ["root", ["child-a", "child-b"]],
      ["child-a", ["grandchild-1"]],
    ]);
    const active = new Set(["root", "child-a", "child-b", "grandchild-1"]);
    const interrupted: string[] = [];
    const tree = new SubagentStopTree({
      listChildren: (id) => children.get(id) ?? [],
      interrupt: (id) => {
        interrupted.push(id);
        active.delete(id);
      },
      wait: () => {},
      isActive: (id) => active.has(id),
    });

    await tree.stopTree("root");
    expect(interrupted).toEqual(["root", "child-a", "grandchild-1", "child-b"]);
    expect(active.size).toBe(0);
    expect(tree.isStopping("root")).toBe(false);

    const parents = new Map([
      ["grandchild-1", "child-a"],
      ["child-a", "root"],
    ]);
    expect(await subagentDepthReached("root", { getParentId: (id) => parents.get(id) }, 2)).toBeUndefined();
    expect(await subagentDepthReached("child-a", { getParentId: (id) => parents.get(id) }, 2)).toBeUndefined();
    expect(await subagentDepthReached("grandchild-1", { getParentId: (id) => parents.get(id) }, 2)).toBe(2);
  });

  test("markdown-math renders LaTeX to Unicode and preserves currency amounts", () => {
    expect(renderLatexMath("\\frac{\\alpha + 1}{\\sqrt{x^2}} \\leq \\infty")).toBe("(α + 1)/√(x²) ≤ ∞");
    expect(isLikelyInlineMath("19.99")).toBe(false);
    expect(isLikelyInlineMath("x^2 + 1")).toBe(true);
    const rendered = renderInline("Cost is $19.99 and formula is $x^2 + \\pi$", {
      level: 0,
      unicode: true,
      hyperlinks: false,
    });
    expect(rendered).toBe("Cost is $19.99 and formula is x² + π");
  });
});
