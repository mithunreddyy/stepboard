/**
 * The lane across the whole server: runs a person is waiting for go first, the Composer goes
 * before queued automatic work, Map children inherit urgency, and learned durations leave out
 * time spent waiting for the model.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { ModelLane, type LaneRequest } from "../src/engine/lane.ts";
import { lanedProvider } from "../src/ai/laned.ts";
import { composeWorkflow } from "../src/ai/composer.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { edge, graph, step } from "./helpers.ts";

const asks = (prompt: string) => graph([step("t", "trigger"), step("ask", "llm", { prompt })], [edge("t", "ask")]);

/** Polls until `check` is true (max ~2 s). */
async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(check());
}

test("a scheduled run's AI step waits behind a manual run's", async () => {
  const ai = new MockProvider();
  const app = createApp({ dbPath: ":memory:", ai, cron: false });
  try {
    app.workflows.create({ id: "auto", name: "A", graph: asks("auto") });
    app.workflows.create({ id: "hand", name: "H", graph: asks("hand") });
    const hold = await app.lane.acquire({ priority: 0, interactive: true });
    const a = app.manager.start({ workflowId: "auto", input: {}, trigger: "schedule" });
    await until(() => app.lane.waiting === 1);
    const h = app.manager.start({ workflowId: "hand", input: {}, trigger: "manual" });
    await until(() => app.lane.waiting === 2);
    hold.release();
    await Promise.all([app.manager.waitFor(a.id), app.manager.waitFor(h.id)]);
    assert.deepEqual(ai.calls.map((c) => c.prompt.split("\n")[0]), ["hand", "auto"]);
  } finally {
    await app.close();
  }
});

test("a Composer request goes ahead of queued automatic work", async () => {
  const ai = new MockProvider();
  ai.respondWith(
    (p) => p.startsWith("Design a workflow"),
    () => JSON.stringify({ name: "Echo", nodes: [{ id: "start", type: "trigger", name: "Start", config: { sampleInput: { x: 1 } } }, { id: "result", type: "output", name: "Result", config: { value: "{{ input.x }}" } }], edges: [{ source: "start", target: "result", handle: null }] }),
  );
  const app = createApp({ dbPath: ":memory:", ai, cron: false });
  try {
    app.workflows.create({ id: "auto", name: "A", graph: asks("auto") });
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const hold = await app.lane.acquire({ priority: 0, interactive: true });
    const runs = Array.from({ length: 20 }, () => app.manager.start({ workflowId: "auto", input: {}, trigger: "schedule" }));
    await until(() => app.lane.waiting === 20);
    const composed = fetch(`${base}/api/compose`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ description: "Echo the number back to me" }) });
    await until(() => app.lane.waiting === 21);
    hold.release();
    assert.equal((await composed).status, 200);
    await Promise.all(runs.map((r) => app.manager.waitFor(r.id)));
    assert.ok(ai.calls[0]!.prompt.startsWith("Design a workflow"));
  } finally {
    await app.close();
  }
});

test("Map children inherit interactive and add the Map step's rank", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "child", name: "C", graph: asks("child") });
    app.workflows.create({ id: "parent", name: "P", graph: graph([step("t", "trigger"), step("each", "map", { items: "{{ input.items }}", workflowId: "child" })], [edge("t", "each")]) });
    const seen: LaneRequest[] = [];
    const real = app.lane.acquire.bind(app.lane);
    app.lane.acquire = (req) => (seen.push(req), real(req));
    await app.manager.waitFor(app.manager.start({ workflowId: "parent", input: { items: [1] }, trigger: "manual" }).id);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.interactive, true);
    // The child's llm alone ranks 2500 (its base weight); the parent's Map step adds its 3000.
    assert.ok(seen[0]!.priority >= 5500, String(seen[0]!.priority));
  } finally {
    await app.close();
  }
});

test("learned durations exclude lane waiting", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "w", name: "W", graph: asks("x") });
    const hold = await app.lane.acquire({ priority: 0, interactive: true });
    setTimeout(() => hold.release(), 300);
    const r = app.manager.start({ workflowId: "w", input: {} });
    await app.manager.waitFor(r.id);
    const done = app.runs.events(r.id).find((e) => e.type === "step.completed" && e.nodeId === "ask")!;
    const learned = app.stats.forWorkflow("w").get("ask")!.ewmaMs;
    assert.ok(Number(done.data?.durationMs) - learned >= 250, `durationMs ${done.data?.durationMs}, learned ${learned}`);
  } finally {
    await app.close();
  }
});

test("modelSlots sets the lane capacity", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false, modelSlots: 2 });
  try {
    const a = await app.lane.acquire({ priority: 0, interactive: false });
    const b = await app.lane.acquire({ priority: 0, interactive: false });
    assert.equal(app.lane.inUse, 2);
    a.release();
    b.release();
  } finally {
    await app.close();
  }
});

test("a Composer test run does not time out while the model lane is busy", async () => {
  const ai = new MockProvider();
  ai.respondWith(
    (p) => p.startsWith("Design a workflow"),
    () => JSON.stringify({ name: "Ask", nodes: [{ id: "start", type: "trigger", name: "Start", config: { sampleInput: { x: 1 } } }, { id: "ask", type: "llm", name: "Ask", config: { prompt: "Say hi" } }, { id: "result", type: "output", name: "Result", config: { value: "{{ steps.ask.text }}" } }], edges: [{ source: "start", target: "ask", handle: null }, { source: "ask", target: "result", handle: null }] }),
  );
  const lane = new ModelLane(1);
  const composerAi = lanedProvider(ai, lane, () => ({ priority: Number.POSITIVE_INFINITY, interactive: true }));
  let queued = false;
  // As the draft comes back, another request queues for the model and holds it for 150 ms once the
  // draft's call releases it, so the test run's AI step has to wait in the lane.
  const real = ai.chat.bind(ai);
  ai.chat = async (req) => {
    const res = await real(req);
    if (req.prompt.startsWith("Design a workflow") && !queued) {
      queued = true;
      void lane.acquire({ priority: Number.POSITIVE_INFINITY, interactive: true }).then((g) => setTimeout(() => g.release(), 150));
    }
    return res;
  };
  const out = await composeWorkflow("Say hi to me please", composerAi, createRegistry(), { lane, rawAi: ai, dryRunTimeoutMs: 50 });
  assert.equal(out.tested, true, JSON.stringify(out.attempts));
  assert.equal(out.attempts.length, 1);
});
