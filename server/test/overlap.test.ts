/**
 * "When a run is already going": with `skip`, automatic starts (schedule, folder, page, webhook,
 * failure handler) are skipped while the workflow has a queued, running or waiting run.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import type { JsonObject } from "../src/engine/types.ts";
import { SkippedError } from "../src/runs/run-manager.ts";
import { edge, graph, step } from "./helpers.ts";

/** A workflow whose run waits for an approval, so it stays active. */
function waiting(trigger: JsonObject) {
  return graph([step("start", "trigger", trigger), step("ok", "approval", { message: "Go?", details: {} })], [edge("start", "ok")]);
}

/** Polls until the run is waiting. */
async function untilWaiting(app: ReturnType<typeof createApp>, runId: string) {
  for (let i = 0; i < 200 && app.runs.get(runId)!.status !== "waiting"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(app.runs.get(runId)!.status, "waiting");
}

test("skip: an automatic start is skipped while a run is going, and recorded", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "wf", name: "W", graph: waiting({ kind: "schedule", cron: "0 0 1 1 *", timezone: "UTC", overlap: "skip" }) });
    app.workflows.create({ id: "other", name: "O", graph: waiting({ kind: "schedule", cron: "0 0 1 1 *", timezone: "UTC", overlap: "start" }) });
    await untilWaiting(app, app.manager.start({ workflowId: "wf", input: {}, trigger: "schedule" }).id);
    assert.throws(() => app.manager.start({ workflowId: "wf", input: {}, trigger: "schedule" }), (e) => e instanceof SkippedError && e.message === "Skipped: a run of this workflow was still going");
    assert.ok(app.manager.lastSkipped("wf"));
    assert.equal(app.manager.lastSkipped("other"), null);
    await untilWaiting(app, app.manager.start({ workflowId: "other", input: {}, trigger: "schedule" }).id);
    assert.doesNotThrow(() => app.manager.start({ workflowId: "other", input: {}, trigger: "schedule" }));
  } finally {
    await app.close();
  }
});

test("skip never applies to manual, fork and map runs", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "wf", name: "W", graph: waiting({ kind: "schedule", cron: "0 0 1 1 *", timezone: "UTC", overlap: "skip" }) });
    const first = app.manager.start({ workflowId: "wf", input: {}, trigger: "manual" });
    await untilWaiting(app, first.id);
    for (const trigger of ["manual", "map"]) assert.doesNotThrow(() => app.manager.start({ workflowId: "wf", input: {}, trigger }));
    assert.doesNotThrow(() => app.manager.fork(first.id, "ok"));
  } finally {
    await app.close();
  }
});

test("every automatic trigger kind is skipped", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "wf", name: "W", graph: waiting({ kind: "schedule", cron: "0 0 1 1 *", timezone: "UTC", overlap: "skip" }) });
    await untilWaiting(app, app.manager.start({ workflowId: "wf", input: {} }).id);
    for (const trigger of ["schedule", "folder", "page", "webhook", "failure"]) assert.throws(() => app.manager.start({ workflowId: "wf", input: {}, trigger }), SkippedError, trigger);
  } finally {
    await app.close();
  }
});

test("a webhook gets 409 with the message, and trigger status shows when it was skipped", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "wf", name: "W", graph: waiting({ kind: "webhook", overlap: "skip" }) });
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const first = (await (await fetch(`${base}/hooks/wf`, { method: "POST" })).json()) as { runId: string };
    await untilWaiting(app, first.runId);
    const res = await fetch(`${base}/hooks/wf`, { method: "POST" });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: "Skipped: a run of this workflow was still going" });
    const status = (await (await fetch(`${base}/api/workflows/wf/trigger`)).json()) as { detail: JsonObject };
    assert.equal(typeof status.detail.skippedAt, "string");
  } finally {
    await app.close();
  }
});

test("a skipped scheduled start logs nothing", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  const errors: unknown[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    app.workflows.create({ id: "wf", name: "W", graph: waiting({ kind: "schedule", cron: "* * * * *", timezone: "UTC", overlap: "skip" }) });
    app.triggers.sync();
    await untilWaiting(app, app.manager.start({ workflowId: "wf", input: {} }).id);
    app.ticker.tick(new Date());
    assert.equal(app.runs.listForWorkflow("wf").length, 1);
    assert.deepEqual(errors, []);
    assert.ok(app.manager.lastSkipped("wf"));
  } finally {
    console.error = real;
    await app.close();
  }
});
