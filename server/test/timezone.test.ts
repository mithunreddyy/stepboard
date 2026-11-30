/**
 * Schedules on local wall-clock time: the time-zone cron evaluator, daylight saving rules, and
 * the schedule trigger's time zones and intervals.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cronDue, intervalNext, isTimeZone, localToUtc, nextRun, nextRunIn, parseCron } from "../src/triggers/cron.ts";
import { openDatabase } from "../src/db/database.ts";
import { TriggerStateRepo } from "../src/db/repositories.ts";
import { validateGraph } from "../src/engine/graph.ts";
import type { Json, JsonObject, Workflow } from "../src/engine/types.ts";
import { createRegistry } from "../src/steps/registry.ts";
import type { TriggerContext } from "../src/triggers/hub.ts";
import { ScheduleTrigger } from "../src/triggers/schedule.ts";
import { graph, step } from "./helpers.ts";

/** A workflow whose trigger has the given config. */
function wf(id: string, trigger: JsonObject): Workflow {
  return { id, name: id, description: "", graph: graph([step("start", "trigger", trigger)], []), version: 1, enabled: true, createdAt: "", updatedAt: "" };
}

/** A schedule source with a clock the test moves, recording every run start. */
function source(at: string, state = new TriggerStateRepo(openDatabase(":memory:"))) {
  const started: { workflowId: string; input: Json }[] = [];
  let clock = new Date(at);
  const ctx: TriggerContext = { state, start: (workflowId, input) => void started.push({ workflowId, input }), now: () => clock, fetch: globalThis.fetch };
  const s = new ScheduleTrigger(ctx);
  /** Moves the clock and ticks once. */
  const tickAt = (t: string) => {
    clock = new Date(t);
    s.tick(clock);
  };
  return { s, started, state, tickAt };
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

test("cron in Asia/Kolkata", () => {
  assert.equal(iso(nextRunIn(parseCron("0 9 * * *"), new Date("2026-11-30T00:00:00Z"), "Asia/Kolkata")), "2026-11-30T03:30:00.000Z");
});

test("cron in America/New_York", () => {
  assert.equal(iso(nextRunIn(parseCron("0 9 * * 1"), new Date("2026-11-30T15:00:00Z"), "America/New_York")), "2026-12-07T14:00:00.000Z");
});

test("spring forward skips the missing time", () => {
  assert.equal(localToUtc(2027, 3, 14, 2, 30, "America/New_York"), null);
  assert.equal(iso(nextRunIn(parseCron("30 2 * * *"), new Date("2027-03-13T12:00:00Z"), "America/New_York")), "2027-03-15T06:30:00.000Z");
});

test("fall back fires once", () => {
  const s = parseCron("30 1 * * *");
  assert.equal(iso(localToUtc(2026, 11, 1, 1, 30, "America/New_York")), "2026-11-01T05:30:00.000Z");
  assert.equal(iso(nextRunIn(s, new Date("2026-11-01T04:00:00Z"), "America/New_York")), "2026-11-01T05:30:00.000Z");
  assert.equal(iso(nextRunIn(s, new Date("2026-11-01T05:30:00Z"), "America/New_York")), "2026-11-02T06:30:00.000Z");
  assert.equal(cronDue(s, new Date("2026-11-01T05:30:00Z"), "America/New_York"), true);
  assert.equal(cronDue(s, new Date("2026-11-01T06:30:00Z"), "America/New_York"), false);
});

test("UTC matches the old evaluator", () => {
  const from = new Date("2026-11-30T10:17:00Z");
  for (const expr of ["*/15 * * * *", "0 9 * * 1-5", "30 2 1 * *", "0 0 29 2 *", "5 4 * * 0"]) {
    assert.equal(iso(nextRunIn(parseCron(expr), from, "UTC")), iso(nextRun(parseCron(expr), from)), expr);
  }
});

test("isTimeZone", () => {
  assert.equal(isTimeZone("Europe/Berlin"), true);
  assert.equal(isTimeZone("UTC"), true);
  assert.equal(isTimeZone("Mars/Base"), false);
  assert.equal(isTimeZone(""), false);
});

test("old triggers stay UTC", () => {
  const { s, started, tickAt } = source("2026-11-30T00:00:00Z");
  s.sync([wf("w", { kind: "schedule", cron: "0 9 * * *" })]);
  tickAt("2026-11-30T03:30:00Z");
  assert.equal(started.length, 0);
  tickAt("2026-11-30T09:00:00Z");
  assert.equal(started.length, 1);
});

test("tick fires on local time", () => {
  const { s, started, tickAt } = source("2026-11-30T00:00:00Z");
  s.sync([wf("w", { kind: "schedule", cron: "0 9 * * *", timezone: "Asia/Kolkata" })]);
  tickAt("2026-11-30T03:30:00Z");
  assert.deepEqual(started.map((x) => (x.input as JsonObject).scheduledAt), ["2026-11-30T03:30:00.000Z"]);
  tickAt("2026-11-30T09:00:00Z");
  assert.equal(started.length, 1);
});

test("catch-up across a DST change", () => {
  const { s, started, state } = source("2027-03-15T20:00:00Z");
  state.set("w", "schedule", { lastFiredAt: "2027-03-13T14:00:00.000Z" });
  s.sync([wf("w", { kind: "schedule", cron: "0 9 * * *", timezone: "America/New_York", catchUp: true })]);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0]!.input, { scheduledAt: "2027-03-15T13:00:00.000Z", missed: true });
});

test("interval from last fire", () => {
  const { s, started, tickAt } = source("2026-11-30T10:00:00Z");
  s.sync([wf("w", { kind: "schedule", scheduleType: "interval", everyAmount: 90, everyUnit: "minutes", timezone: "UTC" })]);
  tickAt("2026-11-30T11:29:00Z");
  assert.equal(started.length, 0);
  tickAt("2026-11-30T11:30:00Z");
  assert.equal(started.length, 1);
  assert.equal((started[0]!.input as JsonObject).scheduledAt, "2026-11-30T11:30:00.000Z");
  tickAt("2026-11-30T11:30:15Z");
  tickAt("2026-11-30T12:59:00Z");
  assert.equal(started.length, 1);
  tickAt("2026-11-30T13:00:10Z");
  assert.equal(started.length, 2);
});

test("interval days keep local time across DST", () => {
  assert.equal(iso(intervalNext(new Date("2027-03-13T14:00:00.000Z"), 1, "days", "America/New_York")), "2027-03-14T13:00:00.000Z");
  assert.equal(iso(intervalNext(new Date("2026-11-30T10:00:00.000Z"), 2, "hours", "America/New_York")), "2026-11-30T12:00:00.000Z");
  assert.equal(iso(intervalNext(new Date("2026-11-30T10:00:00.000Z"), 1, "weeks", "UTC")), "2026-12-07T10:00:00.000Z");
  // 02:30 does not exist on 14 March in New York: the run lands an hour later in wall time.
  assert.equal(iso(intervalNext(new Date("2027-03-13T07:30:00.000Z"), 1, "days", "America/New_York")), "2027-03-14T07:30:00.000Z");
});

test("interval missed while off", () => {
  const cfg = { kind: "schedule", scheduleType: "interval", everyAmount: 60, everyUnit: "minutes", timezone: "UTC" };
  const off = source("2026-11-30T13:30:00Z");
  off.state.set("w", "schedule", { lastFiredAt: "2026-11-30T10:00:00.000Z" });
  off.s.sync([wf("w", cfg)]);
  assert.equal(off.started.length, 0);
  off.tickAt("2026-11-30T13:31:00Z");
  assert.equal(off.started.length, 0);
  off.tickAt("2026-11-30T14:30:00Z");
  assert.equal(off.started.length, 1);

  const on = source("2026-11-30T13:30:00Z");
  on.state.set("w", "schedule", { lastFiredAt: "2026-11-30T10:00:00.000Z" });
  on.s.sync([wf("w", { ...cfg, catchUp: true })]);
  assert.deepEqual(on.started.map((x) => x.input), [{ scheduledAt: "2026-11-30T13:00:00.000Z", missed: true }]);
  on.tickAt("2026-11-30T13:31:00Z");
  assert.equal(on.started.length, 1);
  on.tickAt("2026-11-30T14:00:00Z");
  assert.equal(on.started.length, 2);
});

test("schedule validation: zone, interval amount, no cron needed for intervals", () => {
  const issues = (trigger: JsonObject) => validateGraph(graph([step("start", "trigger", trigger)], []), createRegistry()).map((i) => i.message);
  assert.ok(issues({ kind: "schedule", cron: "0 9 * * *", timezone: "Mars/Base" }).includes("Unknown time zone 'Mars/Base'"));
  assert.ok(issues({ kind: "schedule", scheduleType: "interval", everyAmount: 0, everyUnit: "hours", cron: "" }).includes("Schedule: every must be 1 to 1000"));
  assert.ok(issues({ kind: "schedule", scheduleType: "interval", everyAmount: 5, everyUnit: "years", cron: "" }).includes("Schedule: every unit must be minutes, hours, days or weeks"));
  assert.deepEqual(issues({ kind: "schedule", scheduleType: "interval", everyAmount: 5, everyUnit: "hours", cron: "" }).filter((m) => m.startsWith("Schedule")), []);
});

test("status next run uses the zone", () => {
  const { s } = source("2026-11-30T00:00:00Z");
  s.sync([wf("w", { kind: "schedule", cron: "0 9 * * *", timezone: "Asia/Kolkata" })]);
  const st = s.status("w")!;
  assert.equal(st.detail.nextRun, "2026-11-30T03:30:00.000Z");
  assert.equal(st.detail.timezone, "Asia/Kolkata");
  assert.equal(st.detail.scheduleType, "cron");
  const old = source("2026-11-30T00:00:00Z");
  old.s.sync([wf("w", { kind: "schedule", cron: "0 9 * * *" })]);
  assert.equal(old.s.status("w")!.detail.timezone, "UTC");
});

test("new schedule triggers default to the server zone", () => {
  const defaults = createRegistry().get("trigger")!.defaults();
  assert.equal(defaults.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const field = createRegistry().get("trigger")!.fields.find((f) => f.key === "timezone")!;
  assert.equal(field.fallback, "UTC");
});

test("interval skips a backlog after a gap while running (sleep)", () => {
  const cfg = { kind: "schedule", scheduleType: "interval", everyAmount: 5, everyUnit: "minutes", timezone: "UTC" };
  const off = source("2026-11-30T10:00:00Z");
  off.s.sync([wf("w", cfg)]);
  off.tickAt("2026-11-30T10:05:00Z");
  assert.equal(off.started.length, 1);
  // The laptop sleeps for an hour; timers resume and tick every 15 s.
  for (const t of ["11:05:05", "11:05:20", "11:05:35", "11:05:50"]) off.tickAt(`2026-11-30T${t}Z`);
  assert.equal(off.started.length, 1);
  off.tickAt("2026-11-30T11:10:05Z");
  assert.equal(off.started.length, 2);

  const on = source("2026-11-30T10:00:00Z");
  on.s.sync([wf("w", { ...cfg, catchUp: true })]);
  on.tickAt("2026-11-30T10:05:00Z");
  for (const t of ["11:05:05", "11:05:20", "11:05:35", "11:05:50"]) on.tickAt(`2026-11-30T${t}Z`);
  assert.deepEqual(on.started.slice(1).map((x) => x.input), [{ scheduledAt: "2026-11-30T11:05:00.000Z", missed: true }]);
});
