/**
 * The model lane: one shared queue for model requests, most urgent first, never starving.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { lanedProvider } from "../src/ai/laned.ts";
import { MockProvider, type AiProvider } from "../src/ai/provider.ts";
import { ModelLane, type LaneGrant } from "../src/engine/lane.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("capacity 1 serves one at a time", async () => {
  const lane = new ModelLane(1);
  const a = await lane.acquire({ priority: 0, interactive: false });
  let gotB = false;
  const b = lane.acquire({ priority: 0, interactive: false }).then((g) => ((gotB = true), g));
  await tick();
  assert.equal(gotB, false);
  assert.equal(lane.waiting, 1);
  a.release();
  (await b).release();
  assert.equal(gotB, true);
  assert.equal(lane.inUse, 0);
});

test("interactive before automatic, then priority, then arrival", async () => {
  const lane = new ModelLane(1);
  const hold = await lane.acquire({ priority: 0, interactive: false });
  const order: string[] = [];
  const ask = (name: string, priority: number, interactive: boolean) => lane.acquire({ priority, interactive }).then((g) => (order.push(name), g.release()));
  const all = [ask("auto-low", 1, false), ask("auto-high", 9, false), ask("inter-low", 1, true), ask("inter-high", 5, true), ask("inter-high-later", 5, true)];
  await tick();
  hold.release();
  await Promise.all(all);
  assert.deepEqual(order, ["inter-high", "inter-high-later", "inter-low", "auto-high", "auto-low"]);
});

test("a request waiting 60 s counts as interactive", async () => {
  let now = 0;
  const lane = new ModelLane(1, { now: () => now });
  const hold = await lane.acquire({ priority: 0, interactive: false });
  const order: string[] = [];
  const old = lane.acquire({ priority: 1, interactive: false }).then((g) => (order.push("old"), g.release()));
  now = 60_000;
  const urgent = lane.acquire({ priority: 100, interactive: false }).then((g) => (order.push("urgent"), g.release()));
  await tick();
  hold.release();
  await Promise.all([old, urgent]);
  // Without promotion the higher priority would win; after 60 s the old request outranks it.
  assert.deepEqual(order, ["old", "urgent"]);
});

test("an aborted request leaves the queue and rejects", async () => {
  const lane = new ModelLane(1);
  const hold = await lane.acquire({ priority: 0, interactive: false });
  const ctrl = new AbortController();
  const waiting = lane.acquire({ priority: 0, interactive: false, signal: ctrl.signal });
  await tick();
  assert.equal(lane.waiting, 1);
  ctrl.abort(new Error("cancelled"));
  await assert.rejects(waiting, /cancelled/);
  assert.equal(lane.waiting, 0);
  hold.release();
  assert.equal(lane.inUse, 0);
});

test("release is idempotent and a thrown chat still releases", async () => {
  const lane = new ModelLane(1);
  const g = await lane.acquire({ priority: 0, interactive: false });
  g.release();
  g.release();
  assert.equal(lane.inUse, 0);
  const failing: AiProvider = { name: "x", defaultModel: "m", listModels: async () => [], chat: async () => { throw new Error("model down"); } };
  const ai = lanedProvider(failing, lane, () => ({ priority: 0, interactive: false }));
  await assert.rejects(ai.chat({ prompt: "hi" }), /model down/);
  assert.equal(lane.inUse, 0);
  const next = await lane.acquire({ priority: 0, interactive: false });
  next.release();
});

test("capacity 2 serves two at once", async () => {
  const lane = new ModelLane(2);
  const a = await lane.acquire({ priority: 0, interactive: false });
  const b = await lane.acquire({ priority: 0, interactive: false });
  assert.equal(lane.inUse, 2);
  a.release();
  b.release();
});

test("ahead counts the requests in front, and the grant hook sees the wait", async () => {
  const lane = new ModelLane(1);
  const hold = await lane.acquire({ priority: 0, interactive: false });
  const grants: LaneGrant[] = [];
  const ai = lanedProvider(new MockProvider(), lane, () => ({ priority: 0, interactive: false }), (g) => grants.push(g));
  const first = ai.chat({ prompt: "one" });
  const second = ai.chat({ prompt: "two" });
  await tick();
  hold.release();
  await Promise.all([first, second]);
  assert.deepEqual(grants.map((g) => g.ahead), [0, 1]);
  assert.ok(grants.every((g) => g.waitedMs >= 0));
});
