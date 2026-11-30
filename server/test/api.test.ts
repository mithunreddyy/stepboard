/**
 * End-to-end tests through the real HTTP server: CRUD, runs, approvals, smart fork, webhook,
 * crash recovery, Composer (mock model) and cron.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { composerSystemPrompt } from "../src/ai/composer.ts";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { cronMatches, nextRun, parseCron } from "../src/triggers/cron.ts";
import { edge, graph, step } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "stepboard-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Boots an app on a random port; returns a fetch helper bound to it. */
async function boot(dbName: string, ai = new MockProvider()) {
  const app = createApp({ dbPath: join(dir, dbName), ai, cron: false });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  /** JSON request helper. */
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { app, call };
}

/** Polls until `check` returns a truthy value (max ~3 s). */
async function until<T>(check: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 150; i++) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

const approvalGraph = graph(
  [
    step("start", "trigger"),
    step("double", "code", { inputs: { n: "{{ input.n }}" }, code: "return { n: inputs.n * 2 };" }),
    step("gate", "approval", { message: "Ship {{ steps.double.n }}?", details: null }),
    step("result", "output", { value: { n: "{{ steps.double.n }}", by: "{{ steps.gate.comment }}" } }),
  ],
  [edge("start", "double"), edge("double", "gate"), edge("gate", "result", "approve")],
);

test("CRUD, validation and a synchronous run", async () => {
  const { app, call } = await boot("crud.db");
  const created = await call("POST", "/api/workflows", { name: "Hello" });
  assert.equal(created.status, 200);
  assert.equal(created.body.graph.nodes.length, 2);
  const g = graph([step("start", "trigger"), step("result", "output", { value: "{{ upper(input.name) }}" })], [edge("start", "result")]);
  const updated = await call("PUT", `/api/workflows/${created.body.id}`, { graph: g, expectedVersion: 1 });
  assert.equal(updated.body.version, 2);
  const conflict = await call("PUT", `/api/workflows/${created.body.id}`, { graph: g, expectedVersion: 1 });
  assert.equal(conflict.status, 409);
  const run = await call("POST", `/api/workflows/${created.body.id}/runs`, { input: { name: "ada" }, wait: true });
  assert.equal(run.body.outcome.status, "succeeded");
  assert.equal(run.body.outcome.output, "ADA");
  const detail = await call("GET", `/api/runs/${run.body.run.id}`);
  assert.deepEqual(detail.body.events.map((e: any) => e.seq), detail.body.events.map((_: any, i: number) => i + 1), "journal is gap-free");
  const catalog = await call("GET", "/api/steps");
  assert.ok(catalog.body.some((s: any) => s.type === "ai_route" && s.dynamicHandles));
  await app.close();
});

test("approval flow: pause, decide once, resume; second decision is rejected", async () => {
  const { app, call } = await boot("approve.db");
  const wf = (await call("POST", "/api/workflows", { name: "Gate", graph: approvalGraph })).body;
  const run = (await call("POST", `/api/workflows/${wf.id}/runs`, { input: { n: 21 } })).body;
  const pending = await until(async () => (await call("GET", "/api/approvals?status=pending")).body.find((a: any) => a.runId === run.id));
  assert.equal(pending.message, "Ship 42?");
  assert.equal((await call("GET", `/api/runs/${run.id}`)).body.status, "waiting");
  const ok = await call("POST", `/api/runs/${run.id}/approvals/gate`, { decision: "approve", comment: "ada" });
  assert.equal(ok.status, 200);
  const again = await call("POST", `/api/runs/${run.id}/approvals/gate`, { decision: "reject" });
  assert.equal(again.status, 409);
  const done = await until(async () => {
    const r = (await call("GET", `/api/runs/${run.id}`)).body;
    return r.status === "succeeded" ? r : null;
  });
  assert.deepEqual(done.output, { n: 42, by: "ada" });
  await app.close();
});

test("crash recovery: a waiting run survives a restart and can still be approved", async () => {
  const first = await boot("recover.db");
  const wf = (await first.call("POST", "/api/workflows", { name: "Gate", graph: approvalGraph })).body;
  const run = (await first.call("POST", `/api/workflows/${wf.id}/runs`, { input: { n: 5 } })).body;
  await until(async () => (await first.call("GET", `/api/runs/${run.id}`)).body.status === "waiting");
  await first.app.close();

  const second = await boot("recover.db");
  assert.deepEqual(second.app.recovered.resumed, [run.id]);
  await until(async () => (await second.call("GET", "/api/approvals?status=pending")).body.some((a: any) => a.runId === run.id));
  await second.call("POST", `/api/runs/${run.id}/approvals/gate`, { decision: "approve", comment: "after restart" });
  const done = await until(async () => {
    const r = (await second.call("GET", `/api/runs/${run.id}`)).body;
    return r.status === "succeeded" ? r : null;
  });
  assert.deepEqual(done.output, { n: 10, by: "after restart" });
  const doubles = done.events.filter((e: any) => e.nodeId === "double" && e.type === "step.started");
  assert.equal(doubles.length, 1, "the completed code step was not re-executed after recovery");
  await second.app.close();
});

test("smart fork re-runs only the chosen step and its descendants", async () => {
  const { app, call } = await boot("fork.db");
  const g = graph(
    [
      step("start", "trigger"),
      step("a", "code", { inputs: {}, code: "return 'A';" }, { cache: false }),
      step("b", "code", { inputs: { a: "{{ steps.a }}" }, code: "return inputs.a + 'B';" }, { cache: false }),
      step("c", "code", { inputs: { b: "{{ steps.b }}" }, code: "return inputs.b + 'C';" }, { cache: false }),
      step("result", "output", { value: "{{ steps.c }}" }),
    ],
    [edge("start", "a"), edge("a", "b"), edge("b", "c"), edge("c", "result")],
  );
  const wf = (await call("POST", "/api/workflows", { name: "Chain", graph: g })).body;
  const first = (await call("POST", `/api/workflows/${wf.id}/runs`, { wait: true })).body;
  assert.equal(first.outcome.output, "ABC");
  // Edit step c, then fork from b.
  const edited = structuredClone(g);
  edited.nodes.find((n) => n.id === "c")!.config.code = "return inputs.b + 'Z';";
  await call("PUT", `/api/workflows/${wf.id}`, { graph: edited });
  const fork = (await call("POST", `/api/runs/${first.run.id}/fork`, { nodeId: "b" })).body;
  assert.deepEqual(fork.seededSteps.sort(), ["a", "start"]);
  const done = await until(async () => {
    const r = (await call("GET", `/api/runs/${fork.id}`)).body;
    return r.status === "succeeded" ? r : null;
  });
  assert.equal(done.output, "ABZ");
  assert.ok(!done.events.some((e: any) => e.nodeId === "a" && e.type === "step.started"), "a was seeded, not re-run");
  assert.deepEqual(done.forkedFrom, { runId: first.run.id, nodeId: "b" });
  await app.close();
});

test("webhook trigger with ?wait=1 returns the workflow output", async () => {
  const { app, call } = await boot("hook.db");
  const g = graph([step("start", "trigger", { kind: "webhook" }), step("result", "output", { value: { got: "{{ input.body.msg }}" } })], [edge("start", "result")]);
  const wf = (await call("POST", "/api/workflows", { name: "Hook", graph: g })).body;
  const res = await call("POST", `/hooks/${wf.id}?wait=1`, { msg: "hi" });
  assert.equal(res.body.status, "succeeded");
  assert.deepEqual(res.body.output, { got: "hi" });
  await app.close();
});

test("map fans out into child runs", async () => {
  const { app, call } = await boot("map.db");
  const child = (await call("POST", "/api/workflows", { name: "Square", graph: graph([step("start", "trigger"), step("result", "output", { value: "{{ input.item * input.item }}" })], [edge("start", "result")]) })).body;
  const parent = (
    await call("POST", "/api/workflows", {
      name: "Fan",
      graph: graph([step("start", "trigger"), step("each", "map", { items: "{{ input.xs }}", workflowId: child.id, concurrency: 2, maxItems: 10 }), step("result", "output", { value: "{{ steps.each.results }}" })], [edge("start", "each"), edge("each", "result")]),
    })
  ).body;
  const run = (await call("POST", `/api/workflows/${parent.id}/runs`, { input: { xs: [1, 2, 3, 4] }, wait: true })).body;
  assert.deepEqual(run.outcome.output, [1, 4, 9, 16]);
  const children = (await call("GET", `/api/workflows/${child.id}/runs`)).body;
  assert.equal(children.length, 4);
  assert.ok(children.every((c: any) => c.parentRunId === run.run.id));
  await app.close();
});

test("composer repairs an invalid first draft using validator feedback", async () => {
  const ai = new MockProvider();
  let round = 0;
  ai.respondWith(
    () => true,
    () => {
      round++;
      const nodes = [
        { id: "start", type: "trigger", name: "Start", config: { sampleInput: { n: 5 } } },
        { id: "check", type: "condition", name: "Big?", config: { test: "{{ input.n > 3 }}" } },
        { id: "result", type: "output", name: "Result", config: { value: "big" } },
      ];
      // Round 1 forgets the branch handle; round 2 fixes it.
      const edges = [
        { source: "start", target: "check", handle: null },
        { source: "check", target: "result", handle: round === 1 ? null : "true" },
      ];
      return "Here you go:\n```json\n" + JSON.stringify({ name: "Big check", nodes, edges }) + "\n```";
    },
  );
  const { app, call } = await boot("compose.db", ai);
  const res = await call("POST", "/api/compose", { description: "Say big when n is greater than three", save: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.attempts.length, 2);
  assert.ok(res.body.attempts[0].errors.length > 0);
  assert.equal(res.body.attempts[1].errors.length, 0);
  assert.ok(res.body.workflow.id);
  assert.ok(ai.calls[1]!.prompt.includes("has errors"), "the repair prompt carried the validator errors");
  await app.close();
});

test("composer prompt documents every step type", () => {
  const p = composerSystemPrompt(createRegistry());
  for (const t of ["trigger", "llm", "ai_route", "http", "map", "approval"]) assert.ok(p.includes(`- ${t}:`));
});

test("cron parsing, matching and next run", () => {
  const s = parseCron("*/15 9-17 * * 1-5");
  assert.ok(cronMatches(s, new Date("2026-11-30T09:45:00Z")), "Monday 09:45");
  assert.ok(!cronMatches(s, new Date("2026-11-29T09:45:00Z")), "Sunday");
  assert.equal(nextRun(s, new Date("2026-11-27T17:50:00Z"))!.toISOString(), "2026-11-30T09:00:00.000Z", "Friday evening → Monday 09:00");
  assert.equal(nextRun(parseCron("0 0 29 2 *"), new Date("2026-03-01T00:00:00Z"))!.toISOString(), "2028-02-29T00:00:00.000Z");
  assert.throws(() => parseCron("61 * * * *"));
});

test("bundled examples are valid workflows", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { validateGraph } = await import("../src/engine/graph.ts");
  const examples = join(import.meta.dirname, "../../examples");
  const registry = createRegistry();
  for (const f of readdirSync(examples).filter((x) => x.endsWith(".json"))) {
    const wf = JSON.parse(readFileSync(join(examples, f), "utf8"));
    const errors = validateGraph(wf.graph, registry).filter((i) => i.level !== "warning");
    assert.deepEqual(errors, [], f);
  }
});

test("shutdown completes while a live event stream is still open", async () => {
  const { app } = await boot("sse.db");
  const port = (app.server.address() as AddressInfo).port;
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: controller.signal });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("close() hung with an open SSE client")), 2000));
  await Promise.race([app.close(), timeout]);
  controller.abort();
});

test("composer dry-runs deterministic drafts and repairs runtime failures", async () => {
  const { dryRun } = await import("../src/ai/composer.ts");
  const bad = graph(
    [step("start", "trigger", { sampleInput: { numbers: [1, 2] } }), step("calc", "code", { inputs: { numbers: "{{ input.numbers }}" }, code: "return inputs.numbers.split(',');" })],
    [edge("start", "calc")],
  );
  assert.match((await dryRun(bad, createRegistry()))!, /split is not a function/);
  bad.nodes[1]!.config.code = "return inputs.numbers.length;";
  assert.equal(await dryRun(bad, createRegistry()), null);
  const skipped = graph(
    [step("start", "trigger", { sampleInput: { n: 1 } }), step("c", "condition", { test: "{{ input.n > 5 }}" }), step("out", "output", { value: { msg: "big" } })],
    [edge("start", "c"), edge("c", "out", "true")],
  );
  assert.match((await dryRun(skipped, createRegistry()))!, /output step 'out' was skipped/);
  const oneArm = graph(
    [step("start", "trigger", { sampleInput: { n: 1 } }), step("c", "condition", { test: "{{ input.n > 5 }}" }), step("hi", "transform", { value: { text: "high" } }), step("lo", "transform", { value: { text: "low" } }), step("out", "output", { value: { msg: "{{ steps.hi.text }}" } })],
    [edge("start", "c"), edge("c", "hi", "true"), edge("c", "lo", "false"), edge("hi", "out"), edge("lo", "out")],
  );
  assert.match((await dryRun(oneArm, createRegistry()))!, /reads steps.hi, but 'hi' was skipped.*steps.hi.text \?\? steps.lo.text/);
  const nullField = graph([step("start", "trigger", { sampleInput: { n: 1 } }), step("out", "output", { value: { msg: "{{ input.missing }}" } })], [edge("start", "out")]);
  assert.match((await dryRun(nullField, createRegistry()))!, /Result field 'msg' was null/);
  const withAi = graph([step("start", "trigger"), step("ask", "llm", { prompt: "hi" })], [edge("start", "ask")]);
  assert.equal(await dryRun(withAi, createRegistry()), null, "drafts with AI or side effects are not executed");
});

test("composer normalise unwraps nested workflow objects and the steps alias", async () => {
  const { normalise } = await import("../src/ai/composer.ts");
  const out = normalise({ workflow: { name: "W", steps: [{ id: "start", type: "trigger" }, { id: "x", type: "transform", config: { value: 1 } }], edges: [{ source: "start", target: "x" }] } }, createRegistry());
  assert.equal(out.name, "W");
  assert.deepEqual(out.graph.nodes.map((n) => n.id), ["start", "x"]);
});

test("schedules: bad cron strings are validation errors, and the ticker starts a run", async () => {
  const { app, call } = await boot("cron.db");
  const bad = graph([step("start", "trigger", { kind: "schedule", cron: "every monday" }), step("result", "output", { value: 1 })], [edge("start", "result")]);
  const created = (await call("POST", "/api/workflows", { name: "Bad schedule", graph: bad })).body;
  assert.ok(created.graph && (await call("GET", `/api/workflows/${created.id}`)).body.issues.some((i: any) => /Schedule: Cron needs 5 fields/.test(i.message)));
  const good = graph([step("start", "trigger", { kind: "schedule", cron: "*/5 * * * *", sampleInput: { city: "Pune" } }), step("result", "output", { value: "{{ input.city + ' ' + input.scheduledAt }}" })], [edge("start", "result")]);
  const wf = (await call("POST", "/api/workflows", { name: "Every 5", graph: good })).body;
  app.ticker.tick(new Date("2026-11-30T10:05:00Z"));
  app.ticker.tick(new Date("2026-11-30T10:05:30Z")); // same minute: must not fire twice
  app.ticker.tick(new Date("2026-11-30T10:07:00Z")); // not a multiple of 5: must not fire
  const runs = await until(async () => {
    const r = (await call("GET", `/api/workflows/${wf.id}/runs`)).body;
    return r.length && r[0].status === "succeeded" ? r : null;
  });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].trigger, "schedule");
  assert.equal(runs[0].output, "Pune 2026-11-30T10:05:00.000Z", "scheduled runs start from the sample input");
  await app.close();
});

test("map nesting is capped when workflows map into each other", async () => {
  const { app, call } = await boot("loop.db");
  const a = (await call("POST", "/api/workflows", { name: "A" })).body;
  const loop = graph([step("start", "trigger"), step("each", "map", { items: "{{ [1] }}", workflowId: a.id, concurrency: 1, maxItems: 1 })], [edge("start", "each")]);
  await call("PUT", `/api/workflows/${a.id}`, { graph: loop });
  const run = (await call("POST", `/api/workflows/${a.id}/runs`, { wait: true })).body;
  assert.equal(run.outcome.status, "failed");
  assert.match(run.outcome.error, /nested/);
  await app.close();
});

test("cross-site browser POSTs are refused; same-machine and Origin-less requests pass", async () => {
  const { app } = await boot("origin.db");
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const post = (origin?: string) => fetch(`${base}/api/workflows`, { method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: "{}" });
  assert.equal((await post("https://evil.example")).status, 403);
  assert.equal((await post("http://localhost:5173")).status, 200);
  assert.equal((await post()).status, 200);
  await app.close();
});

test("dry run points at wrong bindings instead of letting guards hide them", async () => {
  const { dryRun } = await import("../src/ai/composer.ts");
  const wrong = graph(
    [step("start", "trigger", { sampleInput: { numbers: [10, 20] } }), step("calc", "code", { inputs: { numbers: "{{ input }}" }, code: "return { avg: inputs.numbers.reduce((a, b) => a + b, 0) };" })],
    [edge("start", "calc")],
  );
  assert.match((await dryRun(wrong, createRegistry()))!, /resolved from \{"numbers":"\{\{ input \}\}"\} to \{"numbers":\{"numbers":\[10,20\]\}\}/);
  wrong.nodes[1]!.config.code = "if (!Array.isArray(inputs.numbers)) return { avg: null }; return { avg: 1 };";
  assert.match((await dryRun(wrong, createRegistry()))!, /returned null for avg/);
});

test("runs remember their model; map children and forks inherit it", async () => {
  const ai = new MockProvider();
  const { app, call } = await boot("model.db", ai);
  const child = (await call("POST", "/api/workflows", { name: "Ask", graph: graph([step("start", "trigger"), step("ask", "llm", { prompt: "{{ input.item }}", model: "" }), step("result", "output", { value: "{{ steps.ask.model }}" })], [edge("start", "ask"), edge("ask", "result")]) })).body;
  const parent = (await call("POST", "/api/workflows", { name: "Fan", graph: graph([step("start", "trigger"), step("each", "map", { items: "{{ [1, 2] }}", workflowId: child.id, concurrency: 2, maxItems: 5 }), step("result", "output", { value: "{{ steps.each.results }}" })], [edge("start", "each"), edge("each", "result")]) })).body;
  const run = (await call("POST", `/api/workflows/${parent.id}/runs`, { model: "chosen-model", wait: true })).body;
  assert.equal(run.run.model, "chosen-model");
  assert.deepEqual(run.outcome.output, ["chosen-model", "chosen-model"], "map children used the run's model");
  const fork = (await call("POST", `/api/runs/${run.run.id}/fork`, { nodeId: "each" })).body;
  assert.equal(fork.model, "chosen-model", "forks keep the source run's model");
  const plain = (await call("POST", `/api/workflows/${child.id}/runs`, { input: { item: "x" }, wait: true })).body;
  assert.equal(plain.run.model, null);
  assert.equal(plain.outcome.output, "mock-1", "no run model: the provider default is used");
  await app.close();
});

test("dry run calls read-only GETs for real and explains web pages and wrong paths", async () => {
  const { createServer } = await import("node:http");
  const { dryRun, canDryRun } = await import("../src/ai/composer.ts");
  const stub = createServer((req, res) => {
    if (req.url === "/page") return res.writeHead(200, { "content-type": "text/html" }).end("<html><body>shop</body></html>");
    if (req.url === "/repos/nodejs/node") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ stargazers_count: 5 }));
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  const wf = (path: string) =>
    graph(
      [step("start", "trigger", { sampleInput: { path } }), step("fetch", "http", { method: "GET", url: `${base}/{{ input.path }}` }), step("out", "output", { value: { stars: "{{ steps.fetch.body.stargazers_count }}" } })],
      [edge("start", "fetch"), edge("fetch", "out")],
    );
  const registry = createRegistry();
  assert.match((await dryRun(wf("page"), registry))!, /got an HTML web page, not JSON data/);
  assert.match((await dryRun(wf("repos/nobody/nothing"), registry))!, /requested .*repos\/nobody\/nothing.* failed: .*HTTP 404.*really exists/);
  assert.equal(await dryRun(wf("repos/nodejs/node"), registry), null);
  const post = wf("x");
  post.nodes[1]!.config.method = "POST";
  assert.equal(canDryRun(post, true), false, "writes are never test-run");
  stub.close();
});

test("composer refuses requests no free API can serve instead of substituting one", async () => {
  const ai = new MockProvider().respondWith(() => true, () => JSON.stringify({ unsupported: "Amazon has no free product search API." }));
  const { app, call } = await boot("unsupported.db", ai);
  const res = await call("POST", "/api/compose", { description: "Find the best monitor on Amazon under 10000 rupees", save: true });
  assert.equal(res.status, 422);
  assert.match(res.body.error, /can't build this with free data sources: Amazon has no free product search API/);
  assert.equal((await call("GET", "/api/workflows")).body.length, 0, "nothing was saved");
  await app.close();
});

test("memory API lists and forgets", async () => {
  const { app, call } = await boot("memory.db");
  try {
    const g = graph(
      [step("t", "trigger"), step("r", "remember", { key: "k", value: 1 }), step("n", "only_new", { items: "{{ input.items }}", identity: "" })],
      [edge("t", "r"), edge("r", "n")],
    );
    app.workflows.create({ id: "wf_mem", name: "Mem", graph: g });
    const run = await call("POST", "/api/workflows/wf_mem/runs", { input: { items: [1, 2] }, wait: true });
    assert.equal(run.body.outcome.status, "succeeded");
    const listed = (await call("GET", "/api/workflows/wf_mem/memory")).body;
    assert.equal(listed.memory[0].key, "k");
    assert.equal(listed.memory[0].value, 1);
    assert.deepEqual(listed.seen, [{ stepId: "n", count: 2 }]);
    assert.equal((await call("DELETE", "/api/workflows/wf_mem/memory/nope")).status, 404);
    assert.deepEqual((await call("DELETE", "/api/workflows/wf_mem/memory/k")).body, { ok: true });
    assert.deepEqual((await call("DELETE", "/api/workflows/wf_mem/seen/n")).body, { ok: true });
    assert.deepEqual((await call("GET", "/api/workflows/wf_mem/memory")).body, { memory: [], seen: [] });
    // Deleting a workflow forgets its memory, so a new workflow reusing the id starts clean.
    await call("POST", "/api/workflows/wf_mem/runs", { input: { items: [1] }, wait: true });
    await call("DELETE", "/api/workflows/wf_mem");
    app.workflows.create({ id: "wf_mem", name: "Again", graph: g });
    assert.deepEqual((await call("GET", "/api/workflows/wf_mem/memory")).body, { memory: [], seen: [] });
  } finally {
    await app.close();
  }
});

test("composer prompt lists the requested files with previews", () => {
  const prompt = composerSystemPrompt(createRegistry(), [
    { name: "resume", type: "pdf", preview: "Jane Doe, data engineer" },
    { name: "jobs", type: "csv", preview: "title,city\nEngineer,Pune" },
  ]);
  assert.match(prompt, /Files this workflow can read:/);
  assert.ok(prompt.includes("- resume (pdf): read with {{ files.resume.text }}"));
  assert.ok(prompt.includes("- jobs (csv): read with {{ files.jobs.text }} or {{ files.jobs.data }}"));
  assert.ok(prompt.includes("Jane Doe, data engineer"));
  assert.ok(prompt.includes("Use a read_file step to get structured fields out of a PDF, text or Markdown file."));
  assert.ok(!composerSystemPrompt(createRegistry()).includes("Files this workflow can read:"));
});

test("a composed draft links the requested files and its test run can read them", async () => {
  const ai = new MockProvider();
  ai.respondWith(
    () => true,
    () =>
      JSON.stringify({
        name: "Echo resume",
        nodes: [
          { id: "start", type: "trigger", name: "Start", config: { sampleInput: {} } },
          { id: "read", type: "transform", name: "Read", config: { value: "{{ files.resume.text }}" } },
          { id: "result", type: "output", name: "Result", config: { value: "{{ steps.read }}" } },
        ],
        edges: [
          { source: "start", target: "read", handle: null },
          { source: "read", target: "result", handle: null },
        ],
      }),
  );
  const { app, call } = await boot("compose-files.db", ai);
  try {
    app.files.put("resume", "cv.txt", new TextEncoder().encode("Jane Doe"));
    const res = await call("POST", "/api/compose", { description: "Echo my resume text back", files: ["resume"] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.graph.files, ["resume"]);
    assert.equal(res.body.tested, true);
    assert.equal(res.body.attempts.length, 1);
    assert.ok(ai.calls[0]!.system!.includes("Jane Doe"));
    const unknown = await call("POST", "/api/compose", { description: "Echo my resume text back", files: ["nope"] });
    assert.equal(unknown.status, 400);
    assert.deepEqual(unknown.body, { error: "File 'nope' is not in the library" });
  } finally {
    await app.close();
  }
});
