/**
 * Schedules as a trigger source: cron on the wall clock of a time zone, or "every N minutes,
 * hours, days or weeks". With catch-up on, a schedule that came due while the server was off
 * fires once, for the latest missed time, when the server is back.
 *
 * A trigger saved without `timezone` is evaluated in UTC, which is what it meant when saved.
 */
import type { Json, JsonObject, Workflow } from "../engine/types.ts";
import { cronDue, intervalNext, nextRunIn, parseCron } from "./cron.ts";
import { triggerConfig, type TriggerContext, type TriggerSource, type TriggerStatus } from "./hub.ts";

/** Upper bound on scheduled times walked to find the latest missed one. */
const MAX_WALK = 100_000;
/** An interval this far past due when the server starts counts as missed, not merely late. */
const LATE_MS = 60_000;

/** The trigger's sample input as an object, so scheduled runs have something to start from. */
function sampleOf(config: JsonObject): JsonObject {
  const s = config.sampleInput;
  return s && typeof s === "object" && !Array.isArray(s) ? (s as JsonObject) : {};
}

/** The zone a trigger is evaluated in. */
function zoneOf(config: JsonObject): string {
  return typeof config.timezone === "string" && config.timezone ? config.timezone : "UTC";
}

/** The interval of an interval trigger, or null when it is a cron trigger or not usable. */
function intervalOf(config: JsonObject): { amount: number; unit: string } | null {
  if (config.scheduleType !== "interval") return null;
  const amount = Number(config.everyAmount);
  const unit = String(config.everyUnit ?? "");
  if (!Number.isInteger(amount) || amount < 1 || amount > 1000 || !["minutes", "hours", "days", "weeks"].includes(unit)) return null;
  return { amount, unit };
}

/** The later of the last fire and the first sighting: intervals count from it. */
function basisOf(state: JsonObject): Date | null {
  const times = [state.lastFiredAt, state.armedAt].filter((t): t is string => typeof t === "string").map((t) => new Date(t).getTime());
  return times.length ? new Date(Math.max(...times)) : null;
}

export class ScheduleTrigger implements TriggerSource {
  readonly kind = "schedule";
  private ctx: TriggerContext;
  private workflows: Workflow[] = [];
  private caughtUp = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(ctx: TriggerContext) {
    this.ctx = ctx;
  }

  /** Checks every `intervalMs`; the timer is unref'd so it never keeps the process alive. */
  start(intervalMs = 15_000): void {
    this.timer = setInterval(() => this.tick(this.ctx.now()), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  sync(workflows: Workflow[]): void {
    this.workflows = workflows;
    const now = this.ctx.now();
    for (const w of workflows) {
      const config = triggerConfig(w)!;
      const state = this.ctx.state.get(w.id, this.kind) ?? {};
      // Without a first sighting, a schedule that never fired before a restart has nothing to catch up from.
      if (!state.lastFiredAt && !state.armedAt) this.ctx.state.set(w.id, this.kind, { ...state, armedAt: now.toISOString() });
      if (this.caughtUp.has(w.id)) continue;
      this.caughtUp.add(w.id);
      const interval = intervalOf(config);
      if (interval) this.resumeInterval(w, config, interval, now);
      else if (config.catchUp === true) this.catchUp(w, config, state, now);
    }
  }

  /** Invalid schedules are skipped here; validation reports them on the board. */
  tick(at: Date): void {
    const minute = new Date(at);
    minute.setUTCSeconds(0, 0);
    for (const w of this.workflows) {
      const config = triggerConfig(w)!;
      const state = this.ctx.state.get(w.id, this.kind) ?? {};
      const interval = intervalOf(config);
      try {
        if (interval) {
          const basis = basisOf(state);
          if (!basis) continue;
          const due = intervalNext(basis, interval.amount, interval.unit, zoneOf(config));
          // Well past due (the machine slept, or the trigger was re-enabled): never fire a backlog.
          if (due.getTime() <= at.getTime() - LATE_MS) this.resumeInterval(w, config, interval, at);
          else if (due <= at) this.fire(w, config, due, false);
          continue;
        }
        if (config.scheduleType === "interval" || typeof config.cron !== "string" || !cronDue(parseCron(config.cron), minute, zoneOf(config))) continue;
      } catch {
        continue;
      }
      if (state.lastFiredAt === minute.toISOString()) continue;
      this.fire(w, config, minute, false);
    }
  }

  status(workflowId: string): TriggerStatus | null {
    const w = this.workflows.find((x) => x.id === workflowId);
    if (!w) return null;
    const config = triggerConfig(w)!;
    const state = this.ctx.state.get(workflowId, this.kind) ?? {};
    const tz = zoneOf(config);
    const scheduleType = config.scheduleType === "interval" ? "interval" : "cron";
    let next: string | null = null;
    let error: string | null = null;
    try {
      if (scheduleType === "interval") {
        const interval = intervalOf(config);
        const basis = basisOf(state);
        if (!interval) error = "Set how often this runs";
        else if (basis) next = intervalNext(basis, interval.amount, interval.unit, tz).toISOString();
      } else next = nextRunIn(parseCron(String(config.cron ?? "")), this.ctx.now(), tz)?.toISOString() ?? null;
    } catch (err) {
      error = (err as Error).message;
    }
    return { kind: this.kind, lastCheckedAt: null, lastFiredAt: (state.lastFiredAt as string | undefined) ?? null, lastError: error, detail: { nextRun: next, timezone: tz, scheduleType } };
  }

  /** Fires one run for the latest scheduled minute in (last fire, now], if there is one. */
  private catchUp(w: Workflow, config: JsonObject, state: JsonObject, now: Date): void {
    const from = (state.lastFiredAt ?? state.armedAt) as string | undefined;
    if (typeof from !== "string" || typeof config.cron !== "string") return;
    let schedule;
    try {
      schedule = parseCron(config.cron);
    } catch {
      return;
    }
    const tz = zoneOf(config);
    let missed: Date | null;
    try {
      missed = nextRunIn(schedule, new Date(from), tz);
    } catch {
      return;
    }
    if (!missed || missed > now) return;
    for (let i = 0; i < MAX_WALK; i++) {
      const after = nextRunIn(schedule, missed, tz);
      if (!after || after > now) break;
      missed = after;
    }
    this.fire(w, config, missed, true);
  }

  /**
   * An interval well past due (at startup, or after a gap while running) either fires once for
   * its latest missed time (with catch-up) or starts counting again from now (without), so it
   * never fires a backlog.
   */
  private resumeInterval(w: Workflow, config: JsonObject, interval: { amount: number; unit: string }, now: Date): void {
    const state = this.ctx.state.get(w.id, this.kind) ?? {};
    const basis = basisOf(state);
    if (!basis) return;
    const tz = zoneOf(config);
    let due: Date;
    try {
      due = intervalNext(basis, interval.amount, interval.unit, tz);
    } catch {
      return;
    }
    if (due.getTime() > now.getTime() - LATE_MS) return;
    if (config.catchUp !== true) {
      this.ctx.state.set(w.id, this.kind, { ...state, armedAt: now.toISOString() });
      return;
    }
    for (let i = 0; i < MAX_WALK; i++) {
      const after = intervalNext(due, interval.amount, interval.unit, tz);
      if (after > now) break;
      due = after;
    }
    this.fire(w, config, due, true);
  }

  /** Starts a run; `lastFiredAt` stores the scheduled time, so intervals never drift. */
  private fire(w: Workflow, config: JsonObject, at: Date, missed: boolean): void {
    const state = this.ctx.state.get(w.id, this.kind) ?? {};
    this.ctx.state.set(w.id, this.kind, { ...state, lastFiredAt: at.toISOString() });
    const input: Json = { ...sampleOf(config), scheduledAt: at.toISOString(), ...(missed ? { missed: true } : {}) };
    try {
      this.ctx.start(w.id, input, this.kind);
    } catch (err) {
      console.error(`Scheduled run of ${w.id} failed to start:`, err);
    }
  }
}
