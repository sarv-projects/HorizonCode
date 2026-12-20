/**
 * date-cwd-reminder.ts — lightweight turn-boundary environment delta injector.
 *
 * Emits a compact `<environment-delta>` reminder ONLY when the local calendar
 * date rolls over or the working directory (`cwd`) changes between turns,
 * avoiding repeated static noise while preventing stale date/cwd assumptions.
 */

export interface EnvironmentSnapshot {
  dateIso: string;
  cwd: string;
}

function formatLocalDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export class DateCwdReminderInjector {
  private lastDate: string | undefined;
  private lastCwd: string | undefined;

  constructor(initial?: Partial<EnvironmentSnapshot>) {
    this.lastDate = initial?.dateIso;
    this.lastCwd = initial?.cwd;
  }

  /**
   * Check current `cwd` and `now` against the last observed snapshot.
   * First call establishes the baseline and returns `undefined` (unless
   * `emitOnFirst` is true); subsequent calls emit a compact XML delta only
   * when date or cwd actually changed.
   */
  check(
    cwd: string,
    now: Date = new Date(),
    opts: { emitOnFirst?: boolean } = {},
  ): string | undefined {
    const dateIso = formatLocalDate(now);
    const first = this.lastDate === undefined && this.lastCwd === undefined;
    const dateChanged = this.lastDate !== undefined && this.lastDate !== dateIso;
    const cwdChanged = this.lastCwd !== undefined && this.lastCwd !== cwd;

    this.lastDate = dateIso;
    this.lastCwd = cwd;

    if (first) {
      if (!opts.emitOnFirst) return undefined;
      return `<environment-delta>\nDate: ${dateIso}\nCwd: ${cwd}\n</environment-delta>`;
    }

    if (!dateChanged && !cwdChanged) return undefined;

    const lines: string[] = [];
    if (dateChanged) lines.push(`Date changed to: ${dateIso}`);
    if (cwdChanged) lines.push(`Working directory changed to: ${cwd}`);
    return `<environment-delta>\n${lines.join("\n")}\n</environment-delta>`;
  }

  snapshot(): Partial<EnvironmentSnapshot> {
    return { dateIso: this.lastDate, cwd: this.lastCwd };
  }
}
