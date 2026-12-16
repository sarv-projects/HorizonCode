/**
 * automation-scheduler.ts — lease-elected automation scheduler core
 * (ruling **1297**).
 *
 * Resolves the docs/08 (scheduler MUST) vs internal design spec (scheduler SKIP)
 * contradiction in favor of a reduced, honest core: persisted jobs
 * (interval or 5-field cron), claim-under-lock dispatch (the file lock
 * elects a single runner per due slot across processes), and an INJECTED
 * executor. The scheduler itself approves nothing: unattended execution
 * keeps the ambient approval posture (asks deny by default), so a job can
 * never widen its own authority by being scheduled.
 *
 * Persistence: `<workspace state>/automations.json` ({jobs:[...]}), atomic
 * tmp+rename writes at 0600. A malformed store reads as empty with a notice
 * (never a crash loop).
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { withFileLockSync } from "./file-lock";
import { ensurePrivateDir, workspaceStateDir } from "./paths";

export type AutomationSchedule =
  | { kind: "interval"; everyMs: number }
  | { kind: "cron"; expr: string };

export interface AutomationJob {
  id: string;
  name: string;
  prompt: string;
  schedule: AutomationSchedule;
  enabled: boolean;
  createdAt: number;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
}

export type AutomationExecutor = (job: AutomationJob) => Promise<void>;

/** Minimal send surface the prompt executor needs (runtime `send`). */
export interface AutomationSendResult {
  text: string;
  aborted: boolean;
  exit?: { terminal: string; detail?: string };
}

/**
 * Executor factory (ruling **1298**): runs the job prompt through the
 * runtime send path. Aborted turns and non-`succeeded` terminals fail the
 * job (status recorded by the scheduler); approvals inside the turn keep
 * the ambient posture — unattended asks deny by default.
 */
export function makeAutomationPromptExecutor(
  send: (
    text: string,
    cb: { onEvent: (ev: unknown) => void },
  ) => Promise<AutomationSendResult>,
): AutomationExecutor {
  return async (job) => {
    const result = await send(job.prompt, { onEvent: () => undefined });
    if (result.aborted) throw new Error(`automation job ${job.id} aborted`);
    if (result.exit !== undefined && result.exit.terminal !== "succeeded") {
      throw new Error(
        `automation job ${job.id} ended ${result.exit.terminal}${result.exit.detail ? `: ${result.exit.detail}` : ""}`,
      );
    }
  };
}

/* --------------------------------- cron --------------------------------- */

export interface ParsedCron {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dom: ReadonlySet<number>;
  month: ReadonlySet<number>;
  dow: ReadonlySet<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

function parseCronField(field: string, min: number, max: number, label: string): ReadonlySet<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    if (part === "") throw new Error(`cron ${label}: empty list element`);
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) throw new Error(`cron ${label}: invalid step ${JSON.stringify(stepPart)}`);
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-");
      lo = Number(a);
      hi = Number(b);
      if (!Number.isInteger(lo) || !Number.isInteger(hi)) throw new Error(`cron ${label}: invalid range ${JSON.stringify(part)}`);
    } else {
      lo = hi = Number(rangePart);
      if (!Number.isInteger(lo)) throw new Error(`cron ${label}: invalid value ${JSON.stringify(part)}`);
    }
    if (lo < min || hi > max || lo > hi) {
      throw new Error(`cron ${label}: value out of range ${JSON.stringify(part)} (allowed ${min}-${max})`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parse a 5-field cron expression (`min hour dom month dow`). Throws typed errors. */
export function parseCronExpression(expr: string): ParsedCron {
  const fields = String(expr ?? "").trim().split(/\s+/).filter((f) => f !== "");
  if (fields.length !== 5) {
    throw new Error(`cron expression must have 5 fields (got ${fields.length}): ${JSON.stringify(expr)}`);
  }
  const [minuteF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  const dowRaw = parseCronField(dowF, 0, 7, "day-of-week");
  const dow = new Set<number>([...dowRaw].map((d) => (d === 7 ? 0 : d)));
  return {
    minute: parseCronField(minuteF, 0, 59, "minute"),
    hour: parseCronField(hourF, 0, 23, "hour"),
    dom: parseCronField(domF, 1, 31, "day-of-month"),
    month: parseCronField(monthF, 1, 12, "month"),
    dow,
    domRestricted: domF !== "*",
    dowRestricted: dowF !== "*",
  };
}

function cronDayMatches(cron: ParsedCron, d: Date): boolean {
  const domHit = cron.dom.has(d.getUTCDate());
  const dowHit = cron.dow.has(d.getUTCDay());
  if (cron.domRestricted && cron.dowRestricted) return domHit || dowHit;
  if (cron.domRestricted) return domHit;
  if (cron.dowRestricted) return dowHit;
  return true;
}

/** Next fire time strictly after `from` (minute resolution, UTC), or undefined when none within ~4 years. */
export function nextCronRun(cron: ParsedCron, from: Date): Date | undefined {
  const t = new Date(from.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  const limit = t.getTime() + 4 * 366 * 86_400_000;
  let guard = 0;
  while (t.getTime() <= limit && guard < 200_000) {
    guard += 1;
    if (!cron.month.has(t.getUTCMonth() + 1)) {
      t.setUTCDate(1);
      t.setUTCHours(0, 0, 0, 0);
      t.setUTCMonth(t.getUTCMonth() + 1);
      continue;
    }
    if (!cronDayMatches(cron, t)) {
      t.setUTCHours(0, 0, 0, 0);
      t.setUTCDate(t.getUTCDate() + 1);
      continue;
    }
    if (!cron.hour.has(t.getUTCHours())) {
      t.setUTCMinutes(0, 0, 0);
      t.setUTCHours(t.getUTCHours() + 1);
      continue;
    }
    if (!cron.minute.has(t.getUTCMinutes())) {
      t.setUTCMinutes(t.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return new Date(t.getTime());
  }
  return undefined;
}

/* ------------------------------- scheduler ------------------------------- */

const JOB_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const NEVER = Number.MAX_SAFE_INTEGER;

export function automationJobsFile(workspace: string): string {
  return path.join(workspaceStateDir(workspace), "automations.json");
}

function computeNextRunAt(schedule: AutomationSchedule, fromMs: number): number {
  if (schedule.kind === "interval") return fromMs + schedule.everyMs;
  const next = nextCronRun(parseCronExpression(schedule.expr), new Date(fromMs));
  return next?.getTime() ?? NEVER;
}

export interface AutomationSchedulerOptions {
  workspace: string;
  executor: AutomationExecutor;
  onNotice?: (message: string) => void;
  tickMs?: number;
  now?: () => number;
}

export interface AutomationScheduler {
  start(): void;
  stop(): void;
  tick(nowMs?: number): Promise<number>;
  listJobs(): AutomationJob[];
  upsertJob(job: AutomationJob): AutomationJob;
  removeJob(id: string): boolean;
}

export function createAutomationScheduler(opts: AutomationSchedulerOptions): AutomationScheduler {
  const file = automationJobsFile(opts.workspace);
  const lockPath = `${file}.lock`;
  const now = opts.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking = false;

  const load = (): AutomationJob[] => {
    try {
      const text = readFileSync(file, "utf8");
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
      const jobs = (parsed as { jobs?: unknown }).jobs;
      return Array.isArray(jobs) ? (jobs as AutomationJob[]) : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      opts.onNotice?.(`automation: jobs file unreadable (${err instanceof Error ? err.message : String(err)}); treating as empty`);
      return [];
    }
  };

  const save = (jobs: readonly AutomationJob[]): void => {
    ensurePrivateDir(path.dirname(file));
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ jobs }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  };

  const withJobs = <T>(fn: (jobs: AutomationJob[]) => T): T =>
    withFileLockSync(lockPath, () => {
      const jobs = load();
      const out = fn(jobs);
      save(jobs);
      return out;
    });

  const scheduler: AutomationScheduler = {
    start(): void {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        void scheduler.tick();
      }, opts.tickMs ?? 30_000);
      (timer as { unref?: () => void }).unref?.();
      void scheduler.tick();
    },
    stop(): void {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
    async tick(nowMs: number = now()): Promise<number> {
      if (ticking) return 0;
      ticking = true;
      try {
        const claimed: AutomationJob[] = [];
        withJobs((jobs) => {
          for (const job of jobs) {
            if (!job.enabled) continue;
            const dueAt = job.nextRunAt ?? NEVER;
            if (dueAt > nowMs) continue;
            job.lastRunAt = nowMs;
            job.nextRunAt = computeNextRunAt(job.schedule, nowMs);
            claimed.push({ ...job });
          }
          return claimed;
        });
        for (const job of claimed) {
          try {
            await opts.executor(job);
            withJobs((jobs) => {
              const row = jobs.find((j) => j.id === job.id);
              if (row) {
                row.lastStatus = "ok";
                row.lastError = undefined;
              }
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            withJobs((jobs) => {
              const row = jobs.find((j) => j.id === job.id);
              if (row) {
                row.lastStatus = "error";
                row.lastError = message.slice(0, 300);
              }
            });
            opts.onNotice?.(`automation: job ${job.id} failed — ${message.slice(0, 200)}`);
          }
        }
        return claimed.length;
      } finally {
        ticking = false;
      }
    },
    listJobs(): AutomationJob[] {
      return load().map((j) => ({ ...j }));
    },
    upsertJob(job: AutomationJob): AutomationJob {
      if (!JOB_ID_RE.test(job.id ?? "")) {
        throw new Error(`automation job id must match [a-z0-9-] (got ${JSON.stringify(job.id ?? null)})`);
      }
      if (typeof job.prompt !== "string" || job.prompt.trim() === "") {
        throw new Error(`automation job ${job.id}: prompt must be a non-empty string`);
      }
      if (job.schedule.kind === "interval") {
        if (!Number.isInteger(job.schedule.everyMs) || job.schedule.everyMs <= 0) {
          throw new Error(`automation job ${job.id}: interval everyMs must be a positive integer`);
        }
      } else {
        parseCronExpression(job.schedule.expr); // throws typed cron errors
      }
      const createdAt = job.createdAt ?? now();
      const stored: AutomationJob = {
        ...job,
        createdAt,
        enabled: job.enabled !== false,
        nextRunAt: job.nextRunAt ?? computeNextRunAt(job.schedule, createdAt),
      };
      withJobs((jobs) => {
        const idx = jobs.findIndex((j) => j.id === stored.id);
        if (idx >= 0) jobs[idx] = stored;
        else jobs.push(stored);
      });
      return { ...stored };
    },
    removeJob(id: string): boolean {
      let removed = false;
      withJobs((jobs) => {
        const idx = jobs.findIndex((j) => j.id === id);
        if (idx >= 0) {
          jobs.splice(idx, 1);
          removed = true;
        }
      });
      return removed;
    },
  };
  return scheduler;
}

