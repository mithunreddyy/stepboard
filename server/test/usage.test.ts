/** What each run spent on AI: tokens always when the service reports them, cost only when it does. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { OpenAICompatibleProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { formatTokens, totalUsage } from "../src/engine/usage.ts";
import { buildReport } from "../src/report/model.ts";
import { edge, graph, step } from "./helpers.ts";

/** Each answer: 100 tokens in, 10 out. `cost` and failures are switched per test. */
let cost: number | undefined = 0.002;
let fail: number[] = [];
const fake = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const refused = body.includes("bad-item");
  if (refused) await new Promise((r) => setTimeout(r, 100));
  const status = fail.shift();
  if (status) return void res.writeHead(status, { "retry-after": "0" }).end("{}");
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: refused ? "nope" : "{}" } }], usage: { prompt_tokens: 100, completion_tokens: 10, ...(cost === undefined ? {} : { cost }) } }));
});
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
after(() => fake.close());
const provider = () => new OpenAICompatibleProvider(`http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`, "m");

async function withApp(work: (t: ReturnType<typeof tools>) => Promise<void>) {
  const app = createApp({ dbPath: ":memory:", ai: provider(), cron: false });
  try {
    await work(tools(app));
  } finally {
    await app.close();
  }
}

function tools(app: ReturnType<typeof createApp>) {
  const make = (name: string, middle: ReturnType<typeof step>) => app.workflows.create({ name, graph: graph([step("t", "trigger"), middle], [edge("t", middle.id)]) });
  const run = async (workflowId: string, input: object = {}, useCache = false) => {
    const { id } = app.manager.start({ workflowId, input: input as any, useCache });
    const outcome = await app.manager.waitFor(id);
    const report = buildReport(app.runs.get(id)!, app.runs.events(id), "w");
    return { id, outcome, report, total: totalUsage(app.runs.events(id)), meta: Object.fromEntries(report.meta) };
  };
  return { app, make, run };
}

test("tokens and the service's cost appear on the run and its step", () =>
  withApp(async ({ make, run }) => {
    const r = await run(make("one", step("a", "llm", { prompt: "hi" })).id);
    assert.deepEqual([r.total!.inputTokens, r.total!.outputTokens, r.total!.calls], [100, 10, 1]);
    assert.equal(r.meta["AI usage"], "110 tokens (100 in, 10 out)");
    assert.equal(r.meta["AI cost reported by the service"], "0.002");
    assert.equal(r.report.steps.find((s) => s.id === "a")!.ai, "110 tokens");
  }));

test("no cost is shown when the service sends none", () =>
  withApp(async ({ make, run }) => {
    cost = undefined;
    const r = await run(make("one", step("a", "llm", { prompt: "hi" })).id);
    cost = 0.002;
    assert.ok(r.meta["AI usage"]);
    assert.equal(r.meta["AI cost reported by the service"], undefined);
  }));

test("every call counts: retries that answered and asking again for the right shape, even when the step fails", () =>
  withApp(async ({ make, run }) => {
    const schema = { type: "object", required: ["x"], properties: { x: { type: "string" } } };
    fail = [503];
    const r = await run(make("shape", step("a", "llm", { prompt: "hi", json: true, schema })).id);
    assert.equal(r.outcome.status, "failed");
    assert.equal(r.total!.calls % 3, 0, "three asks per attempt");
    assert.equal(r.total!.inputTokens, r.total!.calls * 100);
  }));

test("a cached result and a re-run's reused steps cost nothing", () =>
  withApp(async ({ app, make, run }) => {
    const wf = make("cached", step("a", "llm", { prompt: "same", cache: true }));
    const first = await run(wf.id, {}, true);
    const second = await run(wf.id, {}, true);
    assert.equal(second.total, null);
    assert.equal(second.meta["AI usage"], undefined);
    const fork = app.manager.fork(first.id, "t");
    await app.manager.waitFor(fork.id);
    assert.equal(totalUsage(app.runs.events(fork.id)), null);
  }));

test("a parent run includes what its child runs spent", () =>
  withApp(async ({ make, run }) => {
    const child = make("child", step("a", "llm", { prompt: "{{ input.item }}" }));
    const parent = make("parent", step("m", "map", { workflowId: child.id, items: "{{ input.items }}" }));
    const r = await run(parent.id, { items: [1, 2, 3] });
    assert.equal(r.total!.calls, 3);
    assert.equal(r.meta["AI usage"], "330 tokens (300 in, 30 out)");
  }));

test("calls without counts are said, not guessed", () => {
  assert.equal(formatTokens({ calls: 3, inputTokens: 100, outputTokens: 10, unreported: 2, unpriced: 3 }), "110 tokens (100 in, 10 out), not counting 2 calls the service didn't measure");
});

test("saving settings keeps cached answers unless the service or model changed", async () => {
  const app = createApp({ dbPath: ":memory:", ai: provider(), cron: false });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const service = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;
  const save = (body: object) => fetch(`${base}/api/settings/ai`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ baseUrl: service, model: "m", ...body }) });
  try {
    const { make, run } = tools(app);
    await save({});
    const wf = make("kept", step("a", "llm", { prompt: "kept", cache: true }));
    await run(wf.id, {}, true);
    await save({ slots: 8 });
    assert.equal((await run(wf.id, {}, true)).total, null, "still cached");
    await save({ model: "other" });
    assert.ok((await run(wf.id, {}, true)).total, "a new model answers again");
  } finally {
    await app.close();
  }
});

test("a fan-out that fails part way still totals every child, including ones it cancelled", () =>
  withApp(async ({ app, make, run }) => {
    const child = app.workflows.create({
      name: "child",
      graph: graph([step("t", "trigger"), step("a", "llm", { prompt: "{{ input.item }}", json: true }), step("w", "approval", { message: "wait" })], [edge("t", "a"), edge("a", "w")]),
    });
    const parent = make("parent", step("m", "map", { workflowId: child.id, items: "{{ input.items }}", concurrency: 3 }));
    const r = await run(parent.id, { items: ["one", "two", "bad-item"] });
    assert.equal(r.outcome.status, "failed");
    const children = app.runs.listForWorkflow(child.id, 10);
    const report = buildReport(app.runs.get(r.id)!, app.runs.events(r.id), "w", { childEvents: app.runs.descendantEvents(r.id) });
    // The other two items are cancelled, with no approval left behind.
    for (const c of children) await app.manager.waitFor(c.id);
    assert.deepEqual(children.map((c) => app.runs.get(c.id)!.status).sort(), ["cancelled", "cancelled", "failed"]);
    assert.deepEqual(app.approvals.list("pending"), []);
    assert.match(r.outcome.error!, /Child run/);
    // One call per item. The parent's own journal only saw the child that ended before it did.
    assert.equal(totalUsage(app.runs.events(r.id))!.calls, 1);
    assert.equal(Object.fromEntries(report.meta)["AI usage"], "330 tokens (300 in, 30 out)");
  }));
