/**
 * Map with "Wait for the runs" off: child runs start and the parent continues at once.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import type { JsonObject } from "../src/engine/types.ts";
import { edge, graph, step } from "./helpers.ts";

/** Parent: trigger, map over input.items into `child`, then an output. */
function parent(mapConfig: JsonObject) {
  return graph(
    [step("start", "trigger"), step("each", "map", { items: "{{ input.items }}", workflowId: "child", ...mapConfig }), step("out", "output", { value: "{{ steps.each }}" })],
    [edge("start", "each"), edge("each", "out")],
  );
}

const approvalChild = graph([step("start", "trigger"), step("ok", "approval", { message: "Go?", details: {} })], [edge("start", "ok")]);

test("no-wait map returns at once with the started runs", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "child", name: "Child", graph: approvalChild });
    app.workflows.create({ id: "wf", name: "Parent", graph: parent({ wait: false }) });
    const r = app.manager.start({ workflowId: "wf", input: { items: ["a", "b"] } });
    const out = await app.manager.waitFor(r.id);
    assert.equal(out.status, "succeeded");
    const o = out.output as { count: number; started: { runId: string; item: string }[] };
    assert.equal(o.count, 2);
    assert.deepEqual(o.started.map((s) => s.item), ["a", "b"]);
    for (const s of o.started) assert.equal(app.runs.get(s.runId)!.parentRunId, r.id);
    assert.ok(app.runs.events(r.id).some((e) => e.type === "step.log" && e.data?.message === "Started 2 runs without waiting"));
  } finally {
    await app.close();
  }
});

test("a failing child does not fail the parent", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "child", name: "Child", graph: graph([step("start", "trigger"), step("boom", "code", { inputs: {}, code: "throw new Error('boom')" })], [edge("start", "boom")]) });
    app.workflows.create({ id: "wf", name: "Parent", graph: parent({ wait: false }) });
    const r = app.manager.start({ workflowId: "wf", input: { items: [1] } });
    assert.equal((await app.manager.waitFor(r.id)).status, "succeeded");
    const childId = ((await app.manager.waitFor(r.id)).output as { started: { runId: string }[] }).started[0]!.runId;
    assert.equal((await app.manager.waitFor(childId)).status, "failed");
    assert.equal(app.runs.get(r.id)!.status, "succeeded");
  } finally {
    await app.close();
  }
});

test("re-running from a later step does not start the children again", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "child", name: "Child", graph: approvalChild });
    app.workflows.create({ id: "wf", name: "Parent", graph: parent({ wait: false }) });
    const r = app.manager.start({ workflowId: "wf", input: { items: [1, 2] } });
    await app.manager.waitFor(r.id);
    const before = app.runs.listForWorkflow("child").length;
    const fork = app.manager.fork(r.id, "out");
    assert.ok(fork.seededSteps.includes("each"));
    assert.equal((await app.manager.waitFor(fork.id)).status, "succeeded");
    assert.equal(app.runs.listForWorkflow("child").length, before);
  } finally {
    await app.close();
  }
});

test("wait defaults to true", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "child", name: "Child", graph: graph([step("start", "trigger"), step("out", "output", { value: "{{ input.item }}!" })], [edge("start", "out")]) });
    app.workflows.create({ id: "wf", name: "Parent", graph: parent({}) });
    const out = await app.manager.waitFor(app.manager.start({ workflowId: "wf", input: { items: ["x"] } }).id);
    assert.deepEqual(out.output, { count: 1, results: ["x!"] });
  } finally {
    await app.close();
  }
});
