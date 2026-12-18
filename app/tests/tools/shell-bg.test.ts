import { afterEach, describe, expect, test } from "bun:test";
import {
  beginBackgroundCapture,
  clearAllAutoBackgrounds,
  completeBackgroundCapture,
} from "../../src/core/shell-auto-background";
import {
  clearAllManagedBgJobs,
  drainWakeEvents,
  hasActiveSilenceTimer,
  onJobWake,
  shellBgTool,
  waitForJobWake,
  type ShellBgWakeEvent,
} from "../../src/tools/shell-bg";
import { mockToolContext } from "./helpers";

afterEach(async () => {
  clearAllAutoBackgrounds();
  await clearAllManagedBgJobs();
});

function extractJobId(output: string): string {
  const m = output.match(/^job_id=(\S+)$/m);
  if (!m?.[1]) throw new Error(`Missing job_id in output:\n${output}`);
  return m[1];
}

describe("shell_bg tool", () => {
  test("poll reports exited once capture records an exit code", async () => {
    const ctx = mockToolContext({ sessionId: "sess-a" });
    beginBackgroundCapture({
      pid: 9001,
      sessionId: "sess-a",
      command: "sleep 9",
      cwd: ctx.cwd,
      logPath: `${ctx.cwd}/bg.log`,
      initialOutput: "line1\n",
      startedAtMs: Date.now() - 1000,
    });
    completeBackgroundCapture(9001, 0, null);
    const done = await shellBgTool.execute({ op: "poll", pid: 9001 }, ctx);
    expect(done.ok).toBe(true);
    expect(done.output).toContain("exited");
    expect(done.output).toContain("exit_code=0");
    expect(done.output).toContain("sleep 9");
  });

  test("output tails captured lines", async () => {
    const ctx = mockToolContext();
    beginBackgroundCapture({
      pid: 9002,
      sessionId: ctx.sessionId,
      command: "echo hi",
      cwd: ctx.cwd,
      logPath: `${ctx.cwd}/bg2.log`,
      initialOutput: "alpha\nbeta\ngamma\n",
      startedAtMs: Date.now(),
    });
    const r = await shellBgTool.execute({ op: "output", pid: 9002, lines: 2 }, ctx);
    expect(r.ok).toBe(true);
    expect(r.output).toContain("beta");
    expect(r.output).toContain("gamma");
    expect(r.output).not.toContain("alpha");
  });

  test("kill admits shell.exec through the guard", async () => {
    const ctx = mockToolContext({ decision: "ask", approve: false });
    beginBackgroundCapture({
      pid: 999_999,
      sessionId: ctx.sessionId,
      command: "sleep 9",
      cwd: ctx.cwd,
      logPath: `${ctx.cwd}/bg3.log`,
      initialOutput: "",
      startedAtMs: Date.now(),
    });
    const r = await shellBgTool.execute({ op: "kill", pid: 999_999 }, ctx);
    expect(r.ok).toBe(false);
    expect(r.error).toBe("declined by user");
    expect(ctx.guardCalls.some((a) => a.kind === "shell.exec")).toBe(true);
    expect(ctx.approveCalls.length).toBe(1);
  });

  // D-3: a pid is only killable when it is a capture row owned by THIS session.
  test("kill refuses a pid that belongs to another session and signals nothing", async () => {
    const ctx = mockToolContext({ sessionId: "sess-a" });
    beginBackgroundCapture({
      pid: 9003,
      sessionId: "sess-b",
      command: "sleep 9",
      cwd: ctx.cwd,
      logPath: `${ctx.cwd}/bg4.log`,
      initialOutput: "",
      startedAtMs: Date.now(),
    });
    const r = await shellBgTool.execute({ op: "kill", pid: 9003 }, ctx);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("another session");
    // No approval is ever requested for a foreign job.
    expect(ctx.approveCalls.length).toBe(0);
  });

  test("kill refuses an unregistered live pid and leaves it running", async () => {
    const ctx = mockToolContext({ sessionId: "sess-a" });
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 5000)"], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });
    try {
      // Give the child a moment to exist.
      await new Promise((resolve) => setTimeout(resolve, 250));
      const r = await shellBgTool.execute({ op: "kill", pid: child.pid }, ctx);
      expect(r.ok).toBe(false);
      expect(r.error).toContain("not an auto-backgrounded job");
      let alive = true;
      try {
        process.kill(child.pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(true);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });

  test("list never prints another session's command lines", async () => {
    const ctx = mockToolContext({ sessionId: "sess-a" });
    beginBackgroundCapture({
      pid: 9004,
      sessionId: "sess-b",
      command: "echo TOP-SECRET-OTHER-SESSION",
      cwd: ctx.cwd,
      logPath: `${ctx.cwd}/bg5.log`,
      initialOutput: "",
      startedAtMs: Date.now(),
    });
    const r = await shellBgTool.execute({ op: "list" }, ctx);
    expect(r.ok).toBe(true);
    expect(r.output).not.toContain("TOP-SECRET-OTHER-SESSION");
  });
});

describe("shell_bg declarative wake_on (Track E)", () => {
  test(
    "wake_on.exit fires exit event with exitCode via onJobWake and waitForJobWake",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-wake-exit" });
      const seen: ShellBgWakeEvent[] = [];
      const unsub = onJobWake((ev) => seen.push(ev));
      try {
        const start = await shellBgTool.execute(
          {
            op: "start",
            command: 'bun -e "process.exit(7)"',
            wake_on: { exit: true },
          },
          ctx,
        );
        expect(start.ok).toBe(true);
        const jobId = extractJobId(start.output);

        const ev = await waitForJobWake(jobId, 10_000);
        expect(ev).not.toBeNull();
        expect(ev?.jobId).toBe(jobId);
        expect(ev?.trigger).toBe("exit");
        expect(ev?.exitCode).toBe(7);
        expect(typeof ev?.timestampMs).toBe("number");
        expect(seen.some((e) => e.jobId === jobId && e.trigger === "exit" && e.exitCode === 7)).toBe(true);
      } finally {
        unsub();
      }
    },
    15_000,
  );

  test(
    "wake_on.match matches regex across stdout and stderr",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-wake-match" });
      const start = await shellBgTool.execute(
        {
          op: "start",
          command: 'bun -e "console.log(\'booting\'); console.error(\'READY:42\'); console.log(\'done\');"',
          wake_on: { match: ["READY:\\d+"] },
        },
        ctx,
      );
      expect(start.ok).toBe(true);
      const jobId = extractJobId(start.output);

      const ev = await waitForJobWake(jobId, 10_000);
      expect(ev).not.toBeNull();
      expect(ev?.jobId).toBe(jobId);
      expect(ev?.trigger).toBe("match");
      expect(ev?.matchedPattern).toBe("READY:\\d+");
      expect(ev?.matchedLine).toBe("READY:42");
      expect(ev?.matchCount).toBe(1);
    },
    15_000,
  );

  test(
    "wake_on.match falls back to literal substring matching on invalid regex",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-wake-literal" });
      const start = await shellBgTool.execute(
        {
          op: "start",
          command: 'bun -e "console.log(\'prefix [unclosed-bracket suffix\')"',
          wake_on: { match: ["[unclosed-bracket"] },
        },
        ctx,
      );
      expect(start.ok).toBe(true);
      const jobId = extractJobId(start.output);

      const ev = await waitForJobWake(jobId, 10_000);
      expect(ev).not.toBeNull();
      expect(ev?.trigger).toBe("match");
      expect(ev?.matchedPattern).toBe("[unclosed-bracket");
      expect(ev?.matchedLine).toBe("prefix [unclosed-bracket suffix");
      expect(ev?.matchCount).toBe(1);
    },
    15_000,
  );

  test(
    "wake_on.silenceMs resets on output and fires once silent for >= silenceMs",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-wake-silence" });
      const start = await shellBgTool.execute(
        {
          op: "start",
          command:
            'bun -e "console.log(\'tick1\'); setTimeout(() => console.log(\'tick2\'), 120); setTimeout(() => {}, 4000);"',
          wake_on: { match: ["tick2"], silenceMs: 250 },
        },
        ctx,
      );
      expect(start.ok).toBe(true);
      const jobId = extractJobId(start.output);

      // Drain any initial silence event that might fire while the shell boots,
      // then wait for tick2 (which resets the silence timer) and the subsequent silence event.
      let tick2Ev: ShellBgWakeEvent | null = null;
      for (let i = 0; i < 4; i++) {
        const ev = await waitForJobWake(jobId, 8000);
        if (ev?.trigger === "match" && ev.matchedLine === "tick2") {
          tick2Ev = ev;
          break;
        }
      }
      expect(tick2Ev).not.toBeNull();

      const silenceEv = await waitForJobWake(jobId, 5000);
      expect(silenceEv).not.toBeNull();
      expect(silenceEv?.jobId).toBe(jobId);
      expect(silenceEv?.trigger).toBe("silence");
      expect(silenceEv?.silenceMs).toBe(250);
      expect((silenceEv?.timestampMs ?? 0) - (tick2Ev?.timestampMs ?? 0)).toBeGreaterThanOrEqual(200);

      const stopRes = await shellBgTool.execute({ op: "stop", job_id: jobId }, ctx);
      expect(stopRes.ok).toBe(true);
      expect(hasActiveSilenceTimer(jobId)).toBe(false);
    },
    15_000,
  );

  test(
    "wake_on.everyNMatches fires every Nth match and drainWakeEvents empties queue",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-wake-every-n" });
      const start = await shellBgTool.execute(
        {
          op: "start",
          command: 'bun -e "for (let i = 1; i <= 5; i++) console.log(\'ITEM_\' + i);"',
          wake_on: { match: ["ITEM_\\d+"], everyNMatches: 2, exit: true },
        },
        ctx,
      );
      expect(start.ok).toBe(true);
      const jobId = extractJobId(start.output);

      const first = await waitForJobWake(jobId, 10_000);
      const second = await waitForJobWake(jobId, 10_000);
      const exitEv = await waitForJobWake(jobId, 10_000);

      expect(first?.trigger).toBe("every_n_matches");
      expect(first?.matchCount).toBe(2);
      expect(first?.matchedLine).toBe("ITEM_2");

      expect(second?.trigger).toBe("every_n_matches");
      expect(second?.matchCount).toBe(4);
      expect(second?.matchedLine).toBe("ITEM_4");

      expect(exitEv?.trigger).toBe("exit");
      expect(exitEv?.exitCode).toBe(0);

      expect(drainWakeEvents(jobId)).toEqual([]);
    },
    15_000,
  );

  test(
    "drainWakeEvents returns buffered events in FIFO order without waitForJobWake",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-wake-drain" });
      let exitSeen = false;
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((r) => {
        resolveDone = r;
      });
      const unsub = onJobWake((ev) => {
        if (ev.trigger === "exit") {
          exitSeen = true;
          resolveDone();
        }
      });
      try {
        const start = await shellBgTool.execute(
          {
            op: "start",
            command: 'bun -e "console.log(\'HIT A\'); console.log(\'HIT B\');"',
            wake_on: { match: ["HIT"], exit: true },
          },
          ctx,
        );
        expect(start.ok).toBe(true);
        const jobId = extractJobId(start.output);
        await Promise.race([donePromise, new Promise((r) => setTimeout(r, 10_000))]);
        expect(exitSeen).toBe(true);

        const drained = drainWakeEvents(jobId);
        expect(drained.map((e) => e.trigger)).toEqual(["match", "match", "exit"]);
        expect(drained[0]?.matchedLine).toBe("HIT A");
        expect(drained[1]?.matchedLine).toBe("HIT B");
        expect(drainWakeEvents(jobId)).toEqual([]);
      } finally {
        unsub();
      }
    },
    15_000,
  );

  test(
    "clears silence timer immediately on process exit",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-wake-teardown-exit" });
      const fast = await shellBgTool.execute(
        {
          op: "start",
          command: 'bun -e "console.log(\'quick\')"',
          wake_on: { silenceMs: 10_000, exit: true },
        },
        ctx,
      );
      expect(fast.ok).toBe(true);
      const fastJobId = extractJobId(fast.output);
      const exitEv = await waitForJobWake(fastJobId, 8000);
      expect(exitEv?.trigger).toBe("exit");
      expect(hasActiveSilenceTimer(fastJobId)).toBe(false);
    },
    15_000,
  );

  test(
    "clears silence timer immediately on kill/stop",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-wake-teardown-kill" });
      const slow = await shellBgTool.execute(
        {
          op: "start",
          command: 'bun -e "setTimeout(() => {}, 10000)"',
          wake_on: { silenceMs: 10_000 },
        },
        ctx,
      );
      expect(slow.ok).toBe(true);
      const slowJobId = extractJobId(slow.output);
      expect(hasActiveSilenceTimer(slowJobId)).toBe(true);

      const killed = await shellBgTool.execute({ op: "kill", job_id: slowJobId }, ctx);
      expect(killed.ok).toBe(true);
      expect(hasActiveSilenceTimer(slowJobId)).toBe(false);
    },
    15_000,
  );

  test(
    "backward compatibility when wake_on is omitted",
    async () => {
      const ctx = mockToolContext({ sessionId: "sess-no-wake" });
      const start = await shellBgTool.execute(
        {
          op: "start",
          command: 'bun -e "console.log(\'plain-output\')"',
        },
        ctx,
      );
      expect(start.ok).toBe(true);
      const jobId = extractJobId(start.output);
      expect(hasActiveSilenceTimer(jobId)).toBe(false);

      // No wake event should fire
      const timedOut = await waitForJobWake(jobId, 200);
      expect(timedOut).toBeNull();

      // Wait for the background shell command to finish on Windows
      let poll = await shellBgTool.execute({ op: "poll", job_id: jobId }, ctx);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !poll.output.includes("exited")) {
        await new Promise((r) => setTimeout(r, 150));
        poll = await shellBgTool.execute({ op: "poll", job_id: jobId }, ctx);
      }

      expect(poll.ok).toBe(true);
      expect(poll.output).toContain("exited");
      expect(poll.output).toContain("exit_code=0");
      expect(drainWakeEvents(jobId)).toEqual([]);

      const out = await shellBgTool.execute({ op: "output", job_id: jobId }, ctx);
      expect(out.ok).toBe(true);
      expect(out.output).toContain("plain-output");
    },
    15_000,
  );

  test(
    "shell_bg op=wait and op=events enforce session ownership",
    async () => {
      const ctxA = mockToolContext({ sessionId: "sess-a" });
      const ctxB = mockToolContext({ sessionId: "sess-b" });
      const start = await shellBgTool.execute(
        {
          op: "start",
          command: 'bun -e "console.log(\'PING\')"',
          wake_on: { match: ["PING"], exit: true },
        },
        ctxA,
      );
      expect(start.ok).toBe(true);
      const jobId = extractJobId(start.output);

      const foreignWait = await shellBgTool.execute({ op: "wait", job_id: jobId, timeout_ms: 100 }, ctxB);
      expect(foreignWait.ok).toBe(false);
      expect(foreignWait.error).toContain("another session");

      const waitRes = await shellBgTool.execute({ op: "wait", job_id: jobId, timeout_ms: 8000 }, ctxA);
      expect(waitRes.ok).toBe(true);
      const parsed = JSON.parse(waitRes.output) as ShellBgWakeEvent;
      expect(parsed.trigger).toBe("match");
      expect(parsed.matchedLine).toBe("PING");

      const exitRes = await shellBgTool.execute({ op: "wait", job_id: jobId, timeout_ms: 8000 }, ctxA);
      expect(exitRes.ok).toBe(true);
      const exitParsed = JSON.parse(exitRes.output) as ShellBgWakeEvent;
      expect(exitParsed.trigger).toBe("exit");

      const eventsRes = await shellBgTool.execute({ op: "events", job_id: jobId }, ctxA);
      expect(eventsRes.ok).toBe(true);
      expect(JSON.parse(eventsRes.output)).toEqual([]);
    },
    15_000,
  );
});
