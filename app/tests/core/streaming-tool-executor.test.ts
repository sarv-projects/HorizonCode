/**
 * streaming-tool-executor.test.ts — Streaming tool executor unit tests.
 */
import { describe, expect, test } from "bun:test";
import { StreamingToolExecutor } from "../../src/core/streaming-tool-executor";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("StreamingToolExecutor", () => {
  test("runs shared calls concurrently up to maxConcurrency and drains in submission order", async () => {
    const exec = new StreamingToolExecutor({ maxConcurrency: 3 });
    let active = 0;
    let peakActive = 0;

    const durations = [40, 10, 30, 5, 20];
    durations.forEach((ms, idx) => {
      exec.enqueue({
        id: `call-${idx}`,
        name: "read",
        concurrencyClass: "shared",
        async execute() {
          active += 1;
          peakActive = Math.max(peakActive, active);
          await delay(ms);
          active -= 1;
          return { ok: true, output: `out-${idx}` };
        },
      });
    });

    const results = await exec.drainResults();
    expect(peakActive).toBe(3);
    expect(results.map((r) => r.id)).toEqual(["call-0", "call-1", "call-2", "call-3", "call-4"]);
    expect(results.map((r) => r.result.output)).toEqual(["out-0", "out-1", "out-2", "out-3", "out-4"]);
  });

  test("holds exclusive calls behind a serial barrier and blocks subsequent calls until finished", async () => {
    const exec = new StreamingToolExecutor({ maxConcurrency: 5 });
    const events: string[] = [];

    exec.enqueue({
      id: "s1",
      name: "read",
      concurrencyClass: "shared",
      async execute() {
        events.push("start:s1");
        await delay(25);
        events.push("end:s1");
        return { ok: true, output: "s1" };
      },
    });
    exec.enqueue({
      id: "s2",
      name: "grep",
      concurrencyClass: "shared",
      async execute() {
        events.push("start:s2");
        await delay(15);
        events.push("end:s2");
        return { ok: true, output: "s2" };
      },
    });
    exec.enqueue({
      id: "ex1",
      name: "write",
      concurrencyClass: "exclusive",
      async execute() {
        events.push("start:ex1");
        await delay(20);
        events.push("end:ex1");
        return { ok: true, output: "ex1" };
      },
    });
    exec.enqueue({
      id: "s3",
      name: "glob",
      concurrencyClass: "shared",
      async execute() {
        events.push("start:s3");
        await delay(5);
        events.push("end:s3");
        return { ok: true, output: "s3" };
      },
    });

    const results = await exec.drainResults();
    expect(results.map((r) => r.id)).toEqual(["s1", "s2", "ex1", "s3"]);

    const exStart = events.indexOf("start:ex1");
    const exEnd = events.indexOf("end:ex1");
    expect(events.indexOf("end:s1")).toBeLessThan(exStart);
    expect(events.indexOf("end:s2")).toBeLessThan(exStart);
    expect(exEnd).toBeLessThan(events.indexOf("start:s3"));
  });

  test("shell tool error aborts sibling shell calls but NOT non-shell siblings", async () => {
    const exec = new StreamingToolExecutor({ maxConcurrency: 5 });
    let siblingShellAborted = false;
    let siblingReadAborted = false;

    // Fast-failing shell tool
    exec.enqueue({
      id: "sh-fail",
      name: "shell",
      concurrencyClass: "shared",
      async execute() {
        await delay(10);
        return { ok: false, output: "", error: "exit code 1" };
      },
    });

    // Slower sibling shell_bg tool — should be aborted
    exec.enqueue({
      id: "sh-sib",
      name: "shell_bg",
      concurrencyClass: "shared",
      async execute(signal) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 200);
          signal.addEventListener(
            "abort",
            () => {
              siblingShellAborted = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return signal.aborted
          ? { ok: false, output: "", error: "aborted" }
          : { ok: true, output: "done" };
      },
    });

    // Slower non-shell read tool — must NOT be aborted
    exec.enqueue({
      id: "read-sib",
      name: "read",
      concurrencyClass: "shared",
      async execute(signal) {
        signal.addEventListener("abort", () => {
          siblingReadAborted = true;
        });
        await delay(40);
        return { ok: true, output: "file contents" };
      },
    });

    const results = await exec.drainResults();
    expect(exec.siblingAbortController.signal.aborted).toBe(true);
    expect(siblingShellAborted).toBe(true);
    expect(siblingReadAborted).toBe(false);
    expect(results[0]!.result.ok).toBe(false);
    expect(results[1]!.aborted).toBe(true);
    expect(results[2]!.result.ok).toBe(true);
    expect(results[2]!.aborted).toBe(false);
  });

  test("non-shell tool error or throw does NOT abort sibling shell or read calls", async () => {
    const exec = new StreamingToolExecutor({ maxConcurrency: 5 });
    let shellWasAborted = false;

    exec.enqueue({
      id: "read-err",
      name: "read",
      concurrencyClass: "shared",
      async execute() {
        await delay(5);
        throw new Error("ENOENT");
      },
    });

    exec.enqueue({
      id: "sh-ok",
      name: "interactive_exec",
      concurrencyClass: "shared",
      async execute(signal) {
        signal.addEventListener("abort", () => {
          shellWasAborted = true;
        });
        await delay(30);
        return { ok: true, output: "still ok" };
      },
    });

    const results = await exec.drainResults();
    expect(exec.siblingAbortController.signal.aborted).toBe(false);
    expect(shellWasAborted).toBe(false);
    expect(results[0]!.result.ok).toBe(false);
    expect(results[0]!.result.error).toContain("ENOENT");
    expect(results[1]!.result.ok).toBe(true);
    expect(results[1]!.result.output).toBe("still ok");
  });

  test("discard() cancels both in-flight and queued tools cleanly", async () => {
    const exec = new StreamingToolExecutor({ maxConcurrency: 1 });
    let firstAborted = false;
    let secondStarted = false;

    exec.enqueue({
      id: "t1",
      name: "read",
      concurrencyClass: "shared",
      async execute(signal) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 200);
          signal.addEventListener(
            "abort",
            () => {
              firstAborted = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return { ok: false, output: "", error: "aborted" };
      },
    });

    exec.enqueue({
      id: "t2",
      name: "grep",
      concurrencyClass: "shared",
      async execute() {
        secondStarted = true;
        return { ok: true, output: "never" };
      },
    });

    await delay(10);
    exec.discard("stream fallback");

    // Enqueue after discard also resolves as discarded immediately
    exec.enqueue({
      id: "t3",
      name: "glob",
      concurrencyClass: "shared",
      async execute() {
        return { ok: true, output: "never" };
      },
    });

    const results = await exec.drainResults();
    expect(exec.isDiscarded()).toBe(true);
    expect(firstAborted).toBe(true);
    expect(secondStarted).toBe(false);
    expect(results.map((r) => r.discarded)).toEqual([true, true, true]);
    expect(results.every((r) => !r.result.ok)).toBe(true);
  });
});
