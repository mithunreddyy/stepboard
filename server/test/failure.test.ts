/**
 * The failure trigger: a handler workflow runs with the details when another workflow's
 * automatic run fails, once per failed run, never for itself.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db/database.ts";
import { TriggerStateRepo } from "../src/db/repositories.ts";
import type { Json, JsonObject, Workflow } from "../src/engine/types.ts";
import { FailureTrigger, type FinishedRun } from "../src/triggers/failure.ts";
import type { TriggerContext } from "../src/triggers/hub.ts";
import { edge, graph, step } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "stepboard-failure-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A workflow whose trigger has the given config. */
function wf(id: string, trigger: JsonObject): Workflow {
  return { id, name: `Name of ${id}`, description: "", graph: graph([step("start", "trigger", trigger)], []), version: 1, enabled: true, createdAt: "", updatedAt: "" };
}

/** A failure source over the given workflows, recording every handler start. */
function source(all: Workflow[]) {
  const started: { workflowId: string; input: Json; trigger: string }[] = [];
  const ctx: TriggerContext = {
    state: new TriggerStateRepo(openDatabase(":memory:")),
    start: (workflowId, input, trigger) => void started.push({ workflowId, input, trigger }),
    now: () => new Date("2026-11-30T10:00:00Z"),
    fetch: globalThis.fetch,
  };
  const f = new FailureTrigger(ctx, { workflow: (id) => all.find((w) => w.id === id), failedStep: () => "Fetch" });
  f.sync(all.filter((w) => w.graph.nodes[0]!.config.kind === "failure"));
  return { f, started };
}

/** A finished run record. */
function finished(over: Partial<FinishedRun> = {}): FinishedRun {
  return { id: "run_1", workflowId: "wf_a", trigger: "schedule", status: "failed", error: "Step 'Fetch' failed: 500", parentRunId: null, startedAt: "2026-11-30T09:00:00.000Z", finishedAt: "2026-11-30T09:00:05.000Z", ...over };
}

const handler = (id: string, watch: string[] = []) => wf(id, { kind: "failure", watch });

test("fires once for a failed scheduled run with the expected input", () => {
  const { f, started } = source([wf("wf_a", { kind: "schedule" }), handler("h")]);
  f.runFinished(finished());
  f.runFinished(finished());
  assert.equal(started.length, 1);
  assert.equal(started[0]!.workflowId, "h");
  assert.equal(started[0]!.trigger, "failure");
  assert.deepEqual(started[0]!.input, {
    workflowId: "wf_a",
    workflowName: "Name of wf_a",
    runId: "run_1",
    trigger: "schedule",
    status: "failed",
    error: "Step 'Fetch' failed: 500",
    failedStep: "Fetch",
    startedAt: "2026-11-30T09:00:00.000Z",
    finishedAt: "2026-11-30T09:00:05.000Z",
    reportUrl: "/#/runs/run_1/report",
  });
});

test("fires for every automatic trigger and for interrupted runs", () => {
  const { f, started } = source([wf("wf_a", { kind: "schedule" }), handler("h")]);
  ["schedule", "folder", "page", "webhook"].forEach((trigger, i) => f.runFinished(finished({ id: `r${i}`, trigger })));
  f.runFinished(finished({ id: "r9", status: "interrupted" }));
  assert.equal(started.length, 5);
});

test("ignores manual, fork, map child and succeeded runs", () => {
  const { f, started } = source([wf("wf_a", { kind: "schedule" }), handler("h")]);
  f.runFinished(finished({ id: "r1", trigger: "manual" }));
  f.runFinished(finished({ id: "r2", trigger: "fork" }));
  f.runFinished(finished({ id: "r3", trigger: "map", parentRunId: "run_0" }));
  f.runFinished(finished({ id: "r4", trigger: "schedule", parentRunId: "run_0" }));
  f.runFinished(finished({ id: "r5", status: "succeeded" }));
  f.runFinished(finished({ id: "r6", status: "cancelled" }));
  assert.equal(started.length, 0);
});

test("never fires for a handler's own failure", () => {
  const { f, started } = source([handler("h"), handler("h2")]);
  f.runFinished(finished({ workflowId: "h", trigger: "failure" }));
  f.runFinished(finished({ id: "r2", workflowId: "h", trigger: "webhook" }));
  assert.equal(started.length, 0);
});

test("watch filter", () => {
  const { f, started } = source([wf("wf_a", { kind: "schedule" }), wf("wf_b", { kind: "schedule" }), handler("only_a", ["wf_a"]), handler("all")]);
  f.runFinished(finished({ id: "ra", workflowId: "wf_a" }));
  f.runFinished(finished({ id: "rb", workflowId: "wf_b" }));
  assert.deepEqual(started.map((s) => `${s.workflowId}:${(s.input as JsonObject).runId}`).sort(), ["all:ra", "all:rb", "only_a:ra"]);
});

test("status says what it watches and when it last ran", () => {
  const { f } = source([wf("wf_a", { kind: "schedule" }), handler("h", ["wf_a"])]);
  assert.deepEqual(f.status("h")!.detail, { watching: 1 });
  f.runFinished(finished());
  assert.equal(f.status("h")!.lastFiredAt, "2026-11-30T10:00:00.000Z");
});

/** Graph of a handler workflow that just records its input. */
const handlerGraph = graph([step("t", "trigger", { kind: "failure", watch: [] }), step("out", "output", { value: "{{ input }}" })], [edge("t", "out")]);
const jobGraph = graph([step("t", "trigger", { kind: "schedule", cron: "0 0 1 1 *", timezone: "UTC" }), step("wait", "delay", { ms: 5000 })], [edge("t", "wait")]);

test("fires for interrupted runs found at boot, and a restart does not re-dispatch", async () => {
  const db = join(dir, "boot.db");
  const first = createApp({ dbPath: db, ai: new MockProvider(), cron: false });
  first.workflows.create({ id: "job", name: "Nightly", graph: jobGraph });
  first.workflows.create({ id: "handler", name: "On failure", graph: handlerGraph });
  const run = first.runs.create({ id: "run_crashed", workflowId: "job", workflowVersion: 1, graph: jobGraph, trigger: "schedule", input: {}, parentRunId: null, forkedFrom: null, useCache: true, model: null });
  first.runs.setStatus(run.id, "running");
  // Simulates a crash: the database is left with a running run and nothing marks it.
  first.server.close();
  first.triggers.stop();

  const second = createApp({ dbPath: db, ai: new MockProvider(), cron: false });
  try {
    const handled = second.runs.listForWorkflow("handler");
    assert.equal(handled.length, 1);
    const out = await second.manager.waitFor(handled[0]!.id);
    assert.equal((out.output as JsonObject).runId, "run_crashed");
    assert.equal((out.output as JsonObject).status, "interrupted");
  } finally {
    await second.close();
  }
  const third = createApp({ dbPath: db, ai: new MockProvider(), cron: false });
  try {
    assert.equal(third.runs.listForWorkflow("handler").length, 1);
  } finally {
    await third.close();
  }
});

test("a live failed scheduled run starts the handler", async () => {
  const app = createApp({ dbPath: join(dir, "live.db"), ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "handler", name: "On failure", graph: handlerGraph });
    const failing = graph([step("t", "trigger", { kind: "webhook" }), step("boom", "code", { inputs: {}, code: "throw new Error('boom')" })], [edge("t", "boom")]);
    app.workflows.create({ id: "job", name: "Hook job", graph: failing });
    app.triggers.sync();
    const r = app.manager.start({ workflowId: "job", input: {}, trigger: "webhook" });
    await app.manager.waitFor(r.id);
    const handled = app.runs.listForWorkflow("handler");
    assert.equal(handled.length, 1);
    const out = (await app.manager.waitFor(handled[0]!.id)).output as JsonObject;
    assert.equal(out.failedStep, "boom");
    assert.equal(out.workflowName, "Hook job");
  } finally {
    await app.close();
  }
});

test("a run stopped by shutdown does not fire", async () => {
  const db = join(dir, "shutdown.db");
  const app = createApp({ dbPath: db, ai: new MockProvider(), cron: false });
  app.workflows.create({ id: "job", name: "Nightly", graph: jobGraph });
  app.workflows.create({ id: "handler", name: "On failure", graph: handlerGraph });
  app.triggers.sync();
  app.manager.start({ workflowId: "job", input: {}, trigger: "schedule" });
  await new Promise((r) => setTimeout(r, 20));
  await app.close();
  const again = createApp({ dbPath: db, ai: new MockProvider(), cron: false });
  try {
    assert.equal(again.runs.listForWorkflow("handler").length, 0);
  } finally {
    await again.close();
  }
});
