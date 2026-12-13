/**
 * automation-scheduler.test.ts — lease-elected job scheduler core
 * (ruling **1297**): cron/interval schedules, claim-under-lock dispatch,
 * persisted job state. Executor is injected; the scheduler never approves
 * anything itself (unattended turns keep the ambient approval default).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  createAutomationScheduler,
  makeAutomationPromptExecutor,
  nextCronRun,
  parseCronExpression,
  type AutomationJob,
} from "../../src/core/automation-scheduler";
import { cleanupTemps, tempDir } from "./helpers";

afterAll(() => {
  cleanupTemps();
});

describe("cron next-run (1297)", () => {
  test("daily 09:00 and weekday-only schedules", () => {
    const daily = parseCronExpression("0 9 * * *");
    // 2026-01-05 is a Monday.
    expect(nextCronRun(daily, new Date("2026-01-05T08:59:00Z"))?.toISOString()).toBe("2026-01-05T09:00:00.000Z");
    expect(nextCronRun(daily, new Date("2026-01-05T09:00:00Z"))?.toISOString()).toBe("2026-01-06T09:00:00.000Z");
    const weekday = parseCronExpression("30 8 * * 1-5");
    // Friday 2026-01-09 08:30 -> next is Monday 2026-01-12 08:30.
    expect(nextCronRun(weekday, new Date("2026-01-09T08:30:00Z"))?.toISOString()).toBe("2026-01-12T08:30:00.000Z");
  });

  test("steps and lists", () => {
    const step = parseCronExpression("*/15 * * * *");
    expect(nextCronRun(step, new Date("2026-01-05T10:07:00Z"))?.toISOString()).toBe("2026-01-05T10:15:00.000Z");
    const list = parseCronExpression("0 0 1,15 * *");
    expect(nextCronRun(list, new Date("2026-01-10T00:00:00Z"))?.toISOString()).toBe("2026-01-15T00:00:00.000Z");
  });

  test("dom/dow restricted uses OR semantics (standard cron)", () => {
    // dom=15 OR dow=Monday: from Tue 2026-01-13 the dom hit (Thu Jan 15) comes
    // first; from Jan 15 noon the dow hit (Mon Jan 19) beats Feb 15.
    const expr = parseCronExpression("0 12 15 * 1");
    expect(nextCronRun(expr, new Date("2026-01-13T12:00:00Z"))?.toISOString()).toBe("2026-01-15T12:00:00.000Z");
    expect(nextCronRun(expr, new Date("2026-01-15T12:00:00Z"))?.toISOString()).toBe("2026-01-19T12:00:00.000Z");
  });

  test("invalid expressions refuse", () => {
    expect(() => parseCronExpression("* * * *")).toThrow();
    expect(() => parseCronExpression("99 * * * *")).toThrow();
    expect(() => parseCronExpression("a b c d e")).toThrow();
    expect(() => parseCronExpression("*/0 * * * *")).toThrow();
  });
});

describe("automation scheduler (1297)", () => {
  function baseJob(over: Partial<AutomationJob> = {}): AutomationJob {
    return {
      id: "job-1",
      name: "nightly",
      prompt: "run the nightly check",
      schedule: { kind: "interval", everyMs: 60_000 },
      enabled: true,
      createdAt: 0,
      ...over,
    };
  }

  test("due interval job claims once, executes, persists status + next slot", async () => {
    const workspace = tempDir("hz-auto-interval-");
    const ran: string[] = [];
    const scheduler = createAutomationScheduler({
      workspace,
      executor: async (job) => {
        ran.push(job.id);
      },
    });
    scheduler.upsertJob(baseJob());
    const ranCount = await scheduler.tick(new Date("2026-01-05T10:00:00Z").getTime());
    expect(ranCount).toBe(1);
    expect(ran).toEqual(["job-1"]);
    const jobs = scheduler.listJobs();
    expect(jobs[0]?.lastStatus).toBe("ok");
    expect(jobs[0]?.nextRunAt).toBe(new Date("2026-01-05T10:00:00Z").getTime() + 60_000);
    // Not due again at the same instant.
    expect(await scheduler.tick(new Date("2026-01-05T10:00:00Z").getTime())).toBe(0);
    // Persisted on disk.
    const file = path.join(workspace, ".hz", "state", "automations.json");
    expect(existsSync(file)).toBe(true);
    const stored = JSON.parse(readFileSync(file, "utf8")) as { jobs: AutomationJob[] };
    expect(stored.jobs[0]?.id).toBe("job-1");
    scheduler.stop();
  });

  test("disabled and not-yet-due jobs never execute", async () => {
    const workspace = tempDir("hz-auto-disabled-");
    let calls = 0;
    const scheduler = createAutomationScheduler({
      workspace,
      executor: async () => {
        calls += 1;
      },
    });
    scheduler.upsertJob(baseJob({ id: "off", enabled: false }));
    scheduler.upsertJob(baseJob({ id: "future", nextRunAt: Date.now() + 3_600_000 }));
    expect(await scheduler.tick(Date.now())).toBe(0);
    expect(calls).toBe(0);
    scheduler.stop();
  });

  test("executor failure records status and does not crash the tick", async () => {
    const workspace = tempDir("hz-auto-error-");
    const scheduler = createAutomationScheduler({
      workspace,
      executor: async () => {
        throw new Error("executor down");
      },
    });
    scheduler.upsertJob(baseJob());
    expect(await scheduler.tick(Date.now())).toBe(1);
    const job = scheduler.listJobs()[0];
    expect(job?.lastStatus).toBe("error");
    expect(job?.lastError).toContain("executor down");
    scheduler.stop();
  });

  test("two schedulers on one workspace never double-run a claimed slot", async () => {
    const workspace = tempDir("hz-auto-race-");
    let calls = 0;
    const executor = async (): Promise<void> => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 30));
    };
    const a = createAutomationScheduler({ workspace, executor });
    const b = createAutomationScheduler({ workspace, executor });
    a.upsertJob(baseJob());
    const now = Date.now();
    const [ra, rb] = await Promise.all([a.tick(now), b.tick(now)]);
    expect(ra + rb).toBe(1);
    expect(calls).toBe(1);
    a.stop();
    b.stop();
  });

  test("prompt executor maps send outcomes to job status", async () => {
    const job = baseJob();
    const ok = makeAutomationPromptExecutor(async (text, cb) => {
      expect(text).toBe("run the nightly check");
      expect(typeof cb.onEvent).toBe("function");
      return { text: "done", aborted: false, exit: { terminal: "succeeded" } };
    });
    await ok(job);
    const aborted = makeAutomationPromptExecutor(async () => ({ text: "", aborted: true }));
    await expect(aborted(job)).rejects.toThrow("aborted");
    const failed = makeAutomationPromptExecutor(async () => ({
      text: "",
      aborted: false,
      exit: { terminal: "failed", detail: "provider_error" },
    }));
    await expect(failed(job)).rejects.toThrow("provider_error");
  });

  test("cron job next slot advances past the fire time", async () => {
    const workspace = tempDir("hz-auto-cron-");
    const scheduler = createAutomationScheduler({ workspace, executor: async () => undefined });
    scheduler.upsertJob(
      baseJob({ schedule: { kind: "cron", expr: "0 9 * * *" }, nextRunAt: new Date("2026-01-05T09:00:00Z").getTime() }),
    );
    expect(await scheduler.tick(new Date("2026-01-05T09:00:30Z").getTime())).toBe(1);
    expect(scheduler.listJobs()[0]?.nextRunAt).toBe(new Date("2026-01-06T09:00:00Z").getTime());
    scheduler.stop();
  });
});
