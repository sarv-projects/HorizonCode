import { describe, expect, test } from "bun:test";
import {
  CONTINUE_AFTER_SERVER_RESTART,
  RESUME_EXHAUSTED_MESSAGE,
  createSessionRunCoordinator,
  type ExecutionClaimStore,
} from "../src/core/session-run-coordinator";
import { SubagentStopTree, subagentDepthReached } from "../src/core/subagent";

describe("OpenCode Wave 4 ports", () => {
  test("session-run-coordinator: shutdown() preserves durable claims for next-boot restart continuity", async () => {
    const acquired: string[] = [];
    const released: string[] = [];
    const failed: string[] = [];
    const fakeClaimStore = {
      acquireClaim: (id: string) => {
        acquired.push(id);
      },
      releaseClaim: (id: string) => {
        released.push(id);
      },
      markFailed: (id: string) => {
        failed.push(id);
      },
    } as unknown as ExecutionClaimStore;

    let releaseDrain!: () => void;
    const drainStarted = new Promise<void>((res) => {
      releaseDrain = res;
    });

    const coord = createSessionRunCoordinator<string, string>({
      claimStore: fakeClaimStore,
      drain: async (_key, ctx) => {
        releaseDrain();
        await new Promise<void>((res) => {
          ctx.signal.addEventListener("abort", () => res(), { once: true });
        });
      },
    });

    const runPromise = coord.run("sess-restart");
    await drainStarted;
    const stopped = await coord.shutdown("server-restart");
    await runPromise;

    expect(stopped).toBe(1);
    expect(acquired).toEqual(["sess-restart"]);
    expect(released).toEqual([]);
    expect(failed).toEqual([]);
    expect(CONTINUE_AFTER_SERVER_RESTART).toContain("restarted");
    expect(RESUME_EXHAUSTED_MESSAGE).toContain("interrupted repeatedly");
  });

  test("session-run-coordinator: preserveClaimOnInterrupt selectively keeps restart claims vs user cancel", async () => {
    const released: string[] = [];
    const fakeClaimStore = {
      acquireClaim: () => {},
      releaseClaim: (id: string) => {
        released.push(id);
      },
      markFailed: () => {},
    } as unknown as ExecutionClaimStore;

    const started: Record<string, () => void> = {};
    const waitStarted = (id: string) => new Promise<void>((res) => { started[id] = res; });

    const coord = createSessionRunCoordinator<string, string>({
      claimStore: fakeClaimStore,
      preserveClaimOnInterrupt: (reason) => reason === "restart",
      drain: async (key, ctx) => {
        started[key]?.();
        await new Promise<void>((res) => {
          ctx.signal.addEventListener("abort", () => res(), { once: true });
        });
      },
    });

    const p1Started = waitStarted("s1");
    const p1 = coord.run("s1");
    await p1Started;
    coord.interrupt("s1", "restart");
    await p1;

    const p2Started = waitStarted("s2");
    const p2 = coord.run("s2");
    await p2Started;
    coord.interrupt("s2", "user-cancel");
    await p2;

    expect(released).toEqual(["s2"]);
  });

  test("subagent stop-tree & depth guard exports work end-to-end", async () => {
    const parents: Record<string, string | undefined> = { root: undefined, c1: "root", c2: "c1" };
    const reached = await subagentDepthReached("c2", { getParentId: (id) => parents[id] }, 2);
    expect(reached).toBe(2);
    const allowed = await subagentDepthReached("c1", { getParentId: (id) => parents[id] }, 2);
    expect(allowed).toBeUndefined();

    const stopped: string[] = [];
    const tree = new SubagentStopTree({
      listChildren: (id) => (id === "root" ? ["c1"] : []),
      interrupt: (id) => { stopped.push(id); },
      wait: () => {},
      isActive: () => false,
    });
    await tree.stopTree("root");
    expect(stopped).toEqual(["root", "c1"]);
    expect(tree.isStopping("root")).toBe(false);
  });
});
