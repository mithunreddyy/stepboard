/** How many model requests go at once: per provider, backing off when the service says it's busy. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { ModelLane } from "../src/engine/lane.ts";
import { edge, graph, step } from "./helpers.ts";

const ask = () => ({ priority: 0, interactive: true });

test("raising capacity serves waiters at once", async () => {
  const lane = new ModelLane(1);
  await lane.acquire(ask());
  let served = false;
  void lane.acquire(ask()).then(() => (served = true));
  lane.setCapacity(2);
  await new Promise((r) => setImmediate(r));
  assert.equal(served, true);
});

test("a busy service halves the slots once per burst, then they grow back", () => {
  let now = 0;
  const lane = new ModelLane(8, { now: () => now });
  lane.throttled();
  lane.throttled(); // same burst
  assert.equal(lane.capacity, 4);
  now += 10_000;
  lane.throttled();
  assert.equal(lane.capacity, 2);
  for (let i = 0; i < 100; i++) lane.succeeded();
  assert.equal(lane.capacity, 8);
});

test("saved slots apply without a restart and Remove key restores the default", async () => {
  let inFlight = 0;
  let peak = 0;
  let busy = false;
  const fake = createServer(async (req, res) => {
    for await (const _ of req);
    if (busy) return void res.writeHead(429, { "retry-after": "0" }).end("{}");
    peak = Math.max(peak, ++inFlight);
    setTimeout(() => {
      inFlight--;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    }, 100);
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false, modelSlots: 1 });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const put = async (body: object) => {
    const res = await fetch(`${base}/api/settings/ai`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const remote = { baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`, model: "m" };
  const steps = Array.from({ length: 8 }, (_, i) => step("a" + i, "llm", { prompt: "hi " + i }));
  const wf = app.workflows.create({ name: "eight", graph: graph([step("t", "trigger"), ...steps], steps.map((s) => edge("t", s.id))) });
  const run = () => app.manager.waitFor(app.manager.start({ workflowId: wf.id, useCache: false }).id);
  try {
    assert.equal((await put({ ...remote, slots: 0 })).status, 400);
    assert.equal((await put({ ...remote, slots: 17 })).status, 400);
    assert.equal((await put(remote)).body.slots, 1, "a server on this machine starts at one");
    assert.equal((await put({ ...remote, slots: 4 })).body.slots, 4);
    assert.equal((await run()).status, "succeeded");
    assert.equal(peak, 4);
    busy = true;
    await run();
    assert.ok(app.lane.capacity < 4, "429s lower the slots");
    await fetch(`${base}/api/settings/ai`, { method: "DELETE" });
    assert.equal(app.lane.capacity, 1);
  } finally {
    await app.close();
    fake.close();
  }
});
