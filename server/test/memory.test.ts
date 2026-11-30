/**
 * Workflow memory: the storage repos, the Remember step, templates reading `memory`, and the
 * Only new items step with its commit-on-success rule.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db/database.ts";
import { MemoryRepo, SeenRepo, ValidationError } from "../src/db/repositories.ts";
import { MockProvider } from "../src/ai/provider.ts";
import { MemoryCache } from "../src/engine/cache.ts";
import { RunExecutor, type ExecutorOptions } from "../src/engine/executor.ts";
import { validateGraph } from "../src/engine/graph.ts";
import type { StepMemory } from "../src/engine/step-definition.ts";
import type { EngineEvent, Json, JsonObject, WorkflowGraph } from "../src/engine/types.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { createApp } from "../src/app.ts";
import { seenToCommit } from "../src/steps/memory.ts";
import type { RunEvent } from "../src/engine/types.ts";
import { edge, graph, step } from "./helpers.ts";

/** A StepMemory over real repos, bound to one workflow. */
function memoryFor(db = openDatabase(":memory:"), workflowId = "wf") {
  const repo = new MemoryRepo(db);
  const seen = new SeenRepo(db);
  const memory: StepMemory = {
    read: (k) => repo.get(workflowId, k),
    write: (k, v) => repo.set(workflowId, k, v),
    known: (stepId, hashes) => seen.known(workflowId, stepId, hashes),
  };
  return { repo, seen, memory };
}

/** Runs a graph through the executor and returns the outcome and events. */
async function run(g: WorkflowGraph, input: Json = {}, extra: Partial<ExecutorOptions> = {}) {
  const events: EngineEvent[] = [];
  const exec = new RunExecutor({ runId: "r1", graph: g, input, registry: createRegistry(), ai: new MockProvider(), emit: (e) => events.push(e), ...extra });
  const outcome = await exec.execute();
  return { outcome, events };
}

/** Trigger then one step then an output echoing that step. */
function single(type: string, config: Record<string, Json>) {
  return graph([step("t", "trigger"), step("s", type, config), step("out", "output", { value: "{{ steps.s }}" })], [edge("t", "s"), edge("s", "out")]);
}

test("memory set/get/all/delete round-trips JSON values", () => {
  const m = new MemoryRepo(openDatabase(":memory:"));
  m.set("wf", "a", { x: [1, "two"] });
  m.set("wf", "b", 3);
  m.set("other", "a", "elsewhere");
  assert.deepEqual(m.get("wf", "a"), { x: [1, "two"] });
  assert.equal(m.get("wf", "missing"), undefined);
  assert.deepEqual(m.all("wf"), { a: { x: [1, "two"] }, b: 3 });
  assert.deepEqual(m.list("wf").map((r) => r.key), ["a", "b"]);
  m.delete("wf", "a");
  assert.deepEqual(m.all("wf"), { b: 3 });
  m.delete("wf");
  assert.deepEqual(m.all("wf"), {});
  assert.deepEqual(m.all("other"), { a: "elsewhere" });
});

test("memory rejects bad keys", () => {
  const m = new MemoryRepo(openDatabase(":memory:"));
  assert.throws(() => m.set("wf", "bad key", 1), ValidationError);
  assert.throws(() => m.set("wf", "k".repeat(65), 1), ValidationError);
  m.set("wf", "k".repeat(64), 1);
});

test("seen commit keeps the newest 10 000", () => {
  const s = new SeenRepo(openDatabase(":memory:"));
  const hashes = Array.from({ length: 10_005 }, (_, i) => `h${i}`);
  s.commit("wf", "s", hashes, 10_000);
  assert.deepEqual(s.counts("wf"), [{ stepId: "s", count: 10_000 }]);
  assert.equal(s.known("wf", "s", hashes.slice(0, 5)).size, 0);
  assert.equal(s.known("wf", "s", hashes.slice(-5)).size, 5);
});

test("seen commit of an existing hash refreshes it", () => {
  const s = new SeenRepo(openDatabase(":memory:"));
  s.commit("wf", "s", ["a", "b"], 2);
  s.commit("wf", "s", ["a", "c"], 2);
  assert.deepEqual([...s.known("wf", "s", ["a", "b", "c"])].sort(), ["a", "c"]);
  s.clear("wf", "s");
  assert.deepEqual(s.counts("wf"), []);
});

test("remember set stores and outputs the value", async () => {
  const { repo, memory } = memoryFor();
  const { outcome } = await run(single("remember", { key: "last", value: "{{ input.x }}" }), { x: 7 }, { memory });
  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.output, 7);
  assert.equal(repo.get("wf", "last"), 7);
});

test("remember append keeps the last N", async () => {
  const { repo, memory } = memoryFor();
  repo.set("wf", "list", [1, 2, 3]);
  const { outcome } = await run(single("remember", { key: "list", mode: "append", value: 4, keepLast: 3 }), {}, { memory });
  assert.deepEqual(outcome.output, [2, 3, 4]);
  assert.deepEqual(repo.get("wf", "list"), [2, 3, 4]);
  repo.set("wf", "one", "a");
  await run(single("remember", { key: "one", mode: "append", value: "b" }), {}, { memory });
  assert.deepEqual(repo.get("wf", "one"), ["a", "b"]);
});

test("remember increment adds", async () => {
  const { repo, memory } = memoryFor();
  repo.set("wf", "n", 5);
  assert.equal((await run(single("remember", { key: "n", mode: "increment", value: 2 }), {}, { memory })).outcome.output, 7);
  assert.equal((await run(single("remember", { key: "fresh", mode: "increment", value: 1 }), {}, { memory })).outcome.output, 1);
  const bad = await run(single("remember", { key: "n", mode: "increment", value: "x" }), {}, { memory });
  assert.equal(bad.outcome.status, "failed");
  assert.match(bad.outcome.error!, /Remember: increment needs a number, got "x"/);
});

test("templates read memory as it was when the run started", async () => {
  const { memory } = memoryFor();
  const g = graph(
    [step("t", "trigger"), step("r", "remember", { key: "n", value: 2 }), step("a", "transform", { value: "{{ memory.n }}" }), step("out", "output", { value: "{{ steps.a }}" })],
    [edge("t", "r"), edge("r", "a"), edge("a", "out")],
  );
  const { outcome } = await run(g, {}, { memory, memorySnapshot: { n: 1 } });
  assert.equal(outcome.output, 1);
});

test("a step that reads memory is not cached", async () => {
  const cache = new MemoryCache();
  const g = single("transform", { value: "{{ memory.n }}" });
  await run(g, {}, { cache, memorySnapshot: { n: 1 } });
  const second = await run(g, {}, { cache, memorySnapshot: { n: 1 } });
  assert.equal(second.outcome.output, 1);
  const done = second.events.find((e) => e.type === "step.completed" && e.nodeId === "s")!;
  assert.equal(done.data?.cached, undefined);
});

test("remember validates its key", () => {
  const issues = validateGraph(single("remember", { key: "a b", value: 1 }), createRegistry());
  assert.ok(issues.some((i) => i.level === "error" && i.nodeId === "s" && i.message === "Remember: key must be letters, digits or _ (up to 64)"));
});

test("remember is not retried or cached", () => {
  const def = createRegistry().get("remember")!;
  assert.equal(def.retryable, false);
  assert.equal(def.cacheable(step("s", "remember")), false);
  assert.equal(def.category, "Data");
});

/** An app on an in-memory database with one workflow: trigger, Only new items, then `tail`. */
function appWith(onlyNew: Record<string, Json>, tail: "output" | "fail" = "output") {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  const last = tail === "output" ? step("out", "output", { value: "{{ steps.n }}" }) : step("out", "code", { inputs: {}, code: "throw new Error('boom')" });
  app.workflows.create({ id: "wf", name: "Feed", graph: graph([step("t", "trigger"), step("n", "only_new", onlyNew), last], [edge("t", "n"), edge("n", "out")]) });
  const runOnce = async (input: Json) => {
    const r = app.manager.start({ workflowId: "wf", input, trigger: "schedule" });
    const outcome = await app.manager.waitFor(r.id);
    return { id: r.id, outcome, node: app.runs.events(r.id).find((e) => e.type === "step.completed" && e.nodeId === "n")?.data?.output as any };
  };
  return { app, runOnce };
}

test("only new: first run passes all, second only new", async () => {
  const { app, runOnce } = appWith({ items: "{{ input.items }}", identity: "id" });
  const first = await runOnce({ items: [{ id: 1 }, { id: 2 }] });
  assert.equal(first.outcome.status, "succeeded");
  assert.deepEqual(first.node.new, [{ id: 1 }, { id: 2 }]);
  const second = await runOnce({ items: [{ id: 2 }, { id: 3 }] });
  assert.deepEqual(second.node.new, [{ id: 3 }]);
  assert.deepEqual(second.node.seen, [{ id: 2 }]);
  assert.deepEqual(second.node.counts, { new: 1, seen: 1 });
  await app.close();
});

test("only new: duplicates in one batch", async () => {
  const { app, runOnce } = appWith({ items: "{{ input.items }}", identity: "id" });
  const r = await runOnce({ items: [{ id: 1 }, { id: 1 }] });
  assert.deepEqual(r.node.new, [{ id: 1 }]);
  assert.deepEqual(r.node.seen, [{ id: 1 }]);
  await app.close();
});

test("only new: a failed run commits nothing", async () => {
  const { app, runOnce } = appWith({ items: "{{ input.items }}", identity: "id" }, "fail");
  assert.equal((await runOnce({ items: [{ id: 1 }, { id: 2 }] })).outcome.status, "failed");
  const again = await runOnce({ items: [{ id: 1 }, { id: 2 }] });
  assert.equal(again.node.counts.new, 2);
  assert.deepEqual(app.seen.counts("wf"), []);
  await app.close();
});

test("only new: re-run from a later step commits nothing for the seeded step", async () => {
  const { app, runOnce } = appWith({ items: "{{ input.items }}", identity: "id" });
  const first = await runOnce({ items: [{ id: 1 }] });
  app.seen.clear("wf");
  const fork = app.manager.fork(first.id, "out");
  assert.ok(fork.seededSteps.includes("n"));
  assert.equal((await app.manager.waitFor(fork.id)).status, "succeeded");
  assert.deepEqual(app.seen.counts("wf"), []);
  await app.close();
});

test("only new: identity by path and whole item", async () => {
  const byLink = appWith({ items: "{{ input.items }}", identity: "link" });
  const items = [{ link: "a", t: 1 }, { link: "a", t: 2 }];
  assert.equal((await byLink.runOnce({ items })).node.counts.new, 1);
  await byLink.app.close();
  const whole = appWith({ items: "{{ input.items }}", identity: "" });
  assert.equal((await whole.runOnce({ items })).node.counts.new, 2);
  await whole.app.close();
});

test("only new: missing identity field falls back to the whole item and logs once", async () => {
  const { app, runOnce } = appWith({ items: "{{ input.items }}", identity: "link" });
  const r = await runOnce({ items: [{ t: 1 }, { t: 2 }] });
  assert.equal(r.node.counts.new, 2);
  const logs = app.runs.events(r.id).filter((e) => e.type === "step.log" && e.nodeId === "n" && String(e.data?.message).includes("no 'link'"));
  assert.equal(logs.length, 1);
  await app.close();
});

test("only new: items must be a list", async () => {
  const { app, runOnce } = appWith({ items: "{{ input }}", identity: "id" });
  const r = await runOnce({});
  assert.equal(r.outcome.status, "failed");
  assert.match(r.outcome.error!, /Only new items: items must be a list, got object/);
  await app.close();
});

test("only new: secrets in items still match on the next run", async () => {
  const { app, runOnce } = appWith({ items: "{{ input.items }}", identity: "id" });
  app.secrets.set("tok", "s3cret");
  await runOnce({ items: [{ id: "s3cret" }] });
  const again = await runOnce({ items: [{ id: "s3cret" }] });
  assert.equal(again.outcome.status, "succeeded");
  // The journal holds the redacted copy; the step itself compared real values.
  const raw = app.runs.events(again.id).find((e) => e.type === "step.completed" && e.nodeId === "n")!;
  assert.deepEqual((raw.data?.counts ?? (raw.data?.output as any).counts), { new: 0, seen: 1 });
  await app.close();
});

test("seenToCommit skips seeded and errored steps", () => {
  const g = graph([step("t", "trigger"), step("n", "only_new", { items: "{{ input }}", identity: "" })], [edge("t", "n")]);
  const ev = (type: RunEvent["type"], data: Record<string, Json>, seq: number): RunEvent => ({ type, nodeId: "n", data, runId: "r", seq, ts: "" });
  const out = { new: [{ a: 1 }], seen: [{ a: 2 }], counts: { new: 1, seen: 1 } };
  assert.deepEqual(seenToCommit(g, [ev("step.completed", { output: out, seeded: true }, 1)]), []);
  assert.deepEqual(seenToCommit(g, [ev("step.completed", { output: { error: { message: "x" } } }, 1)]), []);
  const res = seenToCommit(g, [ev("step.started", { attempt: 1, config: { identity: "a" } }, 1), ev("step.completed", { output: out }, 2)]);
  assert.equal(res.length, 1);
  assert.equal(res[0]!.stepId, "n");
  assert.equal(res[0]!.hashes.length, 2);
  // `identity: "a"` from the started event, not the node's blank identity: hashes differ from whole-item ones.
  const whole = seenToCommit(g, [ev("step.completed", { output: out }, 2)]);
  assert.notDeepEqual(res[0]!.hashes, whole[0]!.hashes);
});

test("remember stores secrets redacted, and later runs still read the real value", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.secrets.set("tok", "s3cret");
    const g = graph(
      [step("t", "trigger"), step("r", "remember", { key: "k", value: "token={{ secrets.tok }}" }), step("c", "condition", { test: "{{ memory.k == 'token=s3cret' }}" })],
      [edge("t", "r"), edge("r", "c")],
    );
    app.workflows.create({ id: "wf", name: "Secret", graph: g });
    const run = async () => {
      const r = app.manager.start({ workflowId: "wf", input: {}, trigger: "manual" });
      await app.manager.waitFor(r.id);
      return app.runs.events(r.id).find((e) => e.type === "step.completed" && e.nodeId === "c")?.data?.output as JsonObject;
    };
    await run();
    assert.equal(app.memory.get("wf", "k"), "token=[secret:tok]");
    assert.equal(JSON.stringify(app.memory.list("wf")).includes("s3cret"), false);
    assert.deepEqual(await run(), { result: true });
  } finally {
    await app.close();
  }
});
