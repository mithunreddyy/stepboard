/**
 * A dependency-free 5-field cron implementation (minute hour day-of-month month day-of-week),
 * evaluated in UTC, plus the ticker that fires schedule triggers.
 *
 * Supported syntax per field: `*`, numbers, lists `1,5`, ranges `1-5`, steps `*\/15` and `1-30/5`.
 * Day-of-week accepts 0–7 (0 and 7 are Sunday). As in classic cron, when both day-of-month
 * and day-of-week are restricted, a date matches if *either* matches.
 */

/** A parsed schedule: the allowed values of each field. */
export interface CronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

/** Inclusive bounds for each field. */
const BOUNDS: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

/** Expands one field into its set of allowed values; throws on malformed input. */
function parseField(text: string, [min, max]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`Invalid cron field '${part}'`);
    const step = m[4] ? Number(m[4]) : 1;
    const lo = m[1] === "*" ? min : Number(m[2]);
    const hi = m[1] === "*" ? max : m[3] !== undefined ? Number(m[3]) : m[4] ? max : lo;
    if (lo < min || hi > max || lo > hi || step < 1) throw new Error(`Cron field '${part}' out of range ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parses a 5-field cron expression. */
export function parseCron(expr: string): CronSchedule {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("Cron needs 5 fields: minute hour day month weekday");
  const [mi, h, d, mo, w] = fields.map((f, i) => parseField(f, BOUNDS[i]!)) as Set<number>[];
  if (w!.has(7)) w!.add(0);
  return { minutes: mi!, hours: h!, days: d!, months: mo!, weekdays: w!, dayRestricted: fields[2] !== "*", weekdayRestricted: fields[4] !== "*" };
}

/** Whether a UTC date (to the minute) matches the schedule. */
export function cronMatches(s: CronSchedule, date: Date): boolean {
  if (!s.minutes.has(date.getUTCMinutes()) || !s.hours.has(date.getUTCHours()) || !s.months.has(date.getUTCMonth() + 1)) return false;
  const dom = s.days.has(date.getUTCDate());
  const dow = s.weekdays.has(date.getUTCDay());
  if (s.dayRestricted && s.weekdayRestricted) return dom || dow;
  if (s.dayRestricted) return dom;
  if (s.weekdayRestricted) return dow;
  return true;
}

/**
 * Next matching minute strictly after `from`. Skips whole hours/days that cannot match so it
 * stays fast even for sparse schedules; gives up after ~4 years (e.g. Feb 31).
 */
export function nextRun(s: CronSchedule, from: Date): Date | null {
  const d = new Date(from.getTime());
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);
  const limit = from.getTime() + 4 * 366 * 24 * 3600 * 1000;
  while (d.getTime() < limit) {
    if (!s.months.has(d.getUTCMonth() + 1)) {
      d.setUTCMonth(d.getUTCMonth() + 1, 1);
      d.setUTCHours(0, 0);
      continue;
    }
    const dayOk = cronMatches({ ...s, minutes: new Set([d.getUTCMinutes()]), hours: new Set([d.getUTCHours()]) }, d);
    if (!dayOk) {
      d.setUTCDate(d.getUTCDate() + 1);
      d.setUTCHours(0, 0);
      continue;
    }
    if (!s.hours.has(d.getUTCHours())) {
      d.setUTCHours(d.getUTCHours() + 1, 0);
      continue;
    }
    if (s.minutes.has(d.getUTCMinutes())) return d;
    d.setUTCMinutes(d.getUTCMinutes() + 1);
  }
  return null;
}

/** Something that can be fired by the ticker. */
export interface ScheduledWorkflow {
  workflowId: string;
  cron: string;
}

/**
 * Checks schedules every `intervalMs` and fires each matching workflow at most once per minute.
 * `list` is called on every tick, so edits to schedules apply without a restart.
 */
export class CronTicker {
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastFired = new Map<string, number>();
  private list: () => ScheduledWorkflow[];
  private fire: (workflowId: string, at: Date) => void;

  /** Wires the source of schedules and the callback that starts runs. */
  constructor(list: () => ScheduledWorkflow[], fire: (workflowId: string, at: Date) => void) {
    this.list = list;
    this.fire = fire;
  }

  /** Starts ticking; the timer is unref'd so it never keeps the process alive on its own. */
  start(intervalMs = 15_000): void {
    this.timer = setInterval(() => this.tick(new Date()), intervalMs);
    this.timer.unref();
  }

  /** Stops ticking (shutdown and tests). */
  stop(): void {
    clearInterval(this.timer);
  }

  /** One check; exposed for tests. Invalid cron strings are ignored (validation reports them). */
  tick(at: Date): void {
    const minute = Math.floor(at.getTime() / 60_000);
    for (const w of this.list()) {
      try {
        if (this.lastFired.get(w.workflowId) === minute) continue;
        if (cronMatches(parseCron(w.cron), at)) {
          this.lastFired.set(w.workflowId, minute);
          this.fire(w.workflowId, at);
        }
      } catch {
        /* invalid schedule: skip */
      }
    }
  }
}
