/**
 * A dependency-free 5-field cron implementation (minute hour day-of-month month day-of-week),
 * evaluated in UTC or on the wall clock of any IANA time zone (via `Intl.DateTimeFormat`).
 * The schedule trigger source (schedule.ts) builds on it.
 *
 * Daylight saving: a local time that does not exist that day (spring forward) never matches; a
 * local time that happens twice (fall back) is due only at its first instant.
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

/** Local calendar time in a zone. `month` is 1-12, `weekday` 0 (Sunday) to 6. */
export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** One cached formatter per zone; throws RangeError for an unknown zone. */
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
    formatters.set(tz, f);
  }
  return f;
}

/** Whether `tz` is an IANA time zone this runtime knows. */
export function isTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock time `at` shows in `tz`. */
export function wallClock(at: Date, tz: string): WallClock {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(at)) if (p.type !== "literal") parts[p.type] = Number(p.value);
  const { year, month, day, hour, minute } = parts as Record<"year" | "month" | "day" | "hour" | "minute", number>;
  return { year, month, day, hour, minute, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** Milliseconds the zone is ahead of UTC at instant `t` (to the minute). */
function offsetAt(t: number, tz: string): number {
  const w = wallClock(new Date(t), tz);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - Math.floor(t / 60_000) * 60_000;
}

/** The earliest instant showing this wall time in `tz`, or null when it does not exist that day. */
export function localToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date | null {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const DAY = 24 * 3600 * 1000;
  // Offsets either side of the wall time: they differ only across a DST change that day.
  const candidates = [...new Set([guess - offsetAt(guess - DAY, tz), guess - offsetAt(guess + DAY, tz)])].sort((a, b) => a - b);
  for (const t of candidates) {
    const w = wallClock(new Date(t), tz);
    if (w.year === year && w.month === month && w.day === day && w.hour === hour && w.minute === minute) return new Date(t);
  }
  return null;
}

/** The classic day rule (day-of-month or weekday) on a local date. */
function dayMatches(s: CronSchedule, day: number, weekday: number): boolean {
  const dom = s.days.has(day);
  const dow = s.weekdays.has(weekday);
  if (s.dayRestricted && s.weekdayRestricted) return dom || dow;
  if (s.dayRestricted) return dom;
  if (s.weekdayRestricted) return dow;
  return true;
}

/** Whether the schedule is due at this minute in `tz` (a repeated local time only the first time). */
export function cronDue(s: CronSchedule, minute: Date, tz: string): boolean {
  if (tz === "UTC") return cronMatches(s, minute);
  const w = wallClock(minute, tz);
  if (!s.minutes.has(w.minute) || !s.hours.has(w.hour) || !s.months.has(w.month) || !dayMatches(s, w.day, w.weekday)) return false;
  return localToUtc(w.year, w.month, w.day, w.hour, w.minute, tz)?.getTime() === Math.floor(minute.getTime() / 60_000) * 60_000;
}

/** Next due minute strictly after `from`, on the wall clock of `tz`; null after ~4 years. */
export function nextRunIn(s: CronSchedule, from: Date, tz: string): Date | null {
  if (tz === "UTC") return nextRun(s, from);
  const start = wallClock(from, tz);
  const hours = [...s.hours].sort((a, b) => a - b);
  const minutes = [...s.minutes].sort((a, b) => a - b);
  for (let i = 0; i < 4 * 366; i++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + i));
    const [y, m, d] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
    if (!s.months.has(m) || !dayMatches(s, d, date.getUTCDay())) continue;
    for (const h of hours) {
      if (i === 0 && h < start.hour - 1) continue;
      for (const mi of minutes) {
        const t = localToUtc(y, m, d, h, mi, tz);
        if (t && t > from) return t;
      }
    }
  }
  return null;
}

/** Interval units a schedule can repeat in. */
export const INTERVAL_UNITS = ["minutes", "hours", "days", "weeks"];

/**
 * The fire after `basis` for "every N units". Minutes and hours are fixed lengths of time; days
 * and weeks keep the local wall time in `tz`. A local time that doesn't exist that day (spring
 * forward) uses the offset from before the change, which lands an hour later in wall time.
 */
export function intervalNext(basis: Date, amount: number, unit: string, tz: string): Date {
  if (unit === "minutes" || unit === "hours") return new Date(basis.getTime() + amount * (unit === "hours" ? 3_600_000 : 60_000));
  const w = wallClock(basis, tz);
  const day = new Date(Date.UTC(w.year, w.month - 1, w.day + amount * (unit === "weeks" ? 7 : 1)));
  const [y, m, d] = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
  const exact = localToUtc(y, m, d, w.hour, w.minute, tz);
  if (exact) return exact;
  const guess = Date.UTC(y, m - 1, d, w.hour, w.minute);
  return new Date(guess - offsetAt(guess - 24 * 3600 * 1000, tz));
}
