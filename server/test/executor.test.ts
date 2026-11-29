/**
 * Executor tests: token flow, joins, caching, priority, retries, failures, approvals, seeding.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { MemoryCache } from "../src/engine/cache.ts";
import { RunExecutor, type ExecutorOptions } from "../src/engine/executor.ts";
import { criticalPath, indexGraph, upwardRanks, validateGraph } from "../src/engine/graph.ts";
import type { StepDefinition } from "../src/engine/step-definition.ts";
import type { EngineEvent, WorkflowGraph } from "../src/engine/types.ts";
import { BUILTIN_STEPS, createRegistry } from "../src/steps/registry.ts";
import { edge, graph, step } from "./helpers.ts";

/** Runs a graph with the builtin registry plus optional extra steps; returns outcome and events. */
async function run(g: WorkflowGraph, input: unknown = {}, extra: Partial<ExecutorOptions> = {}, steps: StepDefinition[] = []) {
  const events: EngineEvent[] = [];
  const exec = new RunExecutor({
    runId: "r1",
    graph: g,
    input: input as never,
    registry: createRegistry([...BUILTIN_STEPS, ...steps]),
    ai: new MockProvider(),
    emit: (e) => events.push(e),
    ...extra,
  });
  const outcome = await exec.execute();
  return { outcome, events, exec };
}

/** Event types for one node, in order. */
function trail(events: EngineEvent[], nodeId: string): string[] {
  return events.filter((e) => e.nodeId === nodeId).map((e) => e.type);
}

test("linear transform chain passes data through templates", async () => {
  const g = graph(
    [step("t", "trigger"), step("a", "transform", { value: { n: "{{ input.n * 2 }}" } }), step("out", "output", { value: "{{ steps.a.n + 1 }}" })],
    [edge("t", "a"), edge("a", "out")],
  );
  const { outcome } = await run(g, { n: 20 });
  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.output, 41);
});

test("diamond: the join runs once after the taken arm; the other arm is skipped", async () => {
  const g = graph(
    [
      step("t", "trigger"),
      step("check", "condition", { test: "{{ input.n > 5 }}" }),
      step("big", "transform", { value: "big" }),
      step("small", "transform", { value: "small" }),
      step("join", "output", { value: "{{ steps.big ?? steps.small }}" }),
    ],
    [edge("t", "check"), edge("check", "big", "true"), edge("check", "small", "false"), edge("big", "join"), edge("small", "join")],
  );
  const hi = await run(g, { n: 9 });
  assert.equal(hi.outcome.output, "big");
  assert.deepEqual(trail(hi.events, "small"), ["step.skipped"]);
  assert.deepEqual(trail(hi.events, "join").at(-1), "step.completed");
  const lo = await run(g, { n: 1 });
  assert.equal(lo.outcome.output, "small");
  assert.deepEqual(trail(lo.events, "big"), ["step.skipped"]);
});

test("dead paths propagate: a step whose only parent was skipped is skipped too", async () => {
  const g = graph(
    [step("t", "trigger"), step("c", "condition", { test: "{{ false }}" }), step("a", "transform", { value: 1 }), step("b", "transform", { value: 2 })],
    [edge("t", "c"), edge("c", "a", "true"), edge("a", "b")],
  );
  const { events, outcome } = await run(g);
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(trail(events, "a"), ["step.skipped"]);
  assert.deepEqual(trail(events, "b"), ["step.skipped"]);
});

test("memoisation: an unchanged pure step is served from cache on re-run", async () => {
  const cache = new MemoryCache();
  const g = graph(
    [step("t", "trigger"), step("code", "code", { inputs: { x: "{{ input.x }}" }, code: "return inputs.x * 3;" }), step("out", "output", { value: "{{ steps.code }}" })],
    [edge("t", "code"), edge("code", "out")],
  );
  const first = await run(g, { x: 2 }, { cache });
  assert.equal(first.outcome.output, 6);
  const second = await run(g, { x: 2 }, { cache });
  const done = second.events.find((e) => e.nodeId === "code" && e.type === "step.completed")!;
  assert.equal(done.data?.cached, true);
  assert.ok(!second.events.some((e) => e.nodeId === "code" && e.type === "step.started"));
  const changed = await run(g, { x: 5 }, { cache });
  assert.equal(changed.outcome.output, 15, "different input → cache miss → recomputed");
  const fresh = await run(g, { x: 2 }, { cache, useCache: false });
  assert.ok(fresh.events.some((e) => e.nodeId === "code" && e.type === "step.started"), "useCache=false forces execution");
});

test("critical-path priority: with one slot, the head of the heavy chain starts first", async () => {
  const order: string[] = [];
  /** Test step that records when it starts. */
  const probe: StepDefinition = {
    ...BUILTIN_STEPS.find((s) => s.type === "transform")!,
    type: "probe",
    cacheable: () => false,
    /** Records the start order instead of doing work. */
    async run(_c, ctx) {
      order.push(ctx.node.id);
      return { output: null };
    },
  };
  // light: t → light (w=1);  heavy: t → h1 (w=1) → h2 (w=100)
  const g = graph(
    [step("t", "trigger"), step("light", "probe"), step("h1", "probe"), step("h2", "probe")],
    [edge("t", "light"), edge("t", "h1"), edge("h1", "h2")],
  );
  const weights: Record<string, number> = { t: 0, light: 1, h1: 1, h2: 100 };
  await run(g, {}, { concurrency: 1, weightOf: (n) => weights[n.id]! }, [probe]);
  assert.deepEqual(order, ["h1", "h2", "light"]);

  const index = indexGraph(g);
  const ranks = upwardRanks(index, (n) => weights[n.id]!);
  assert.equal(ranks.get("t"), 101);
  assert.deepEqual(criticalPath(index, ranks), ["t", "h1", "h2"]);
});

test("retries with backoff, then success", async () => {
  let calls = 0;
  /** Fails twice, then succeeds. */
  const flaky: StepDefinition = {
    ...BUILTIN_STEPS.find((s) => s.type === "code")!,
    type: "flaky",
    cacheable: () => false,
    /** Throws on the first two calls. */
    async run() {
      calls++;
      if (calls < 3) throw new Error(`boom ${calls}`);
      return { output: "ok" };
    },
  };
  const g = graph([step("t", "trigger"), step("f", "flaky", {}, { retry: { attempts: 3, backoffMs: 5 } })], [edge("t", "f")]);
  const { outcome, events } = await run(g, {}, {}, [flaky]);
  assert.equal(outcome.status, "succeeded");
  assert.equal(calls, 3);
  assert.equal(events.filter((e) => e.type === "step.retry").length, 2);
});

test("failure stops the run; onError=continue turns it into an error output", async () => {
  const bad = step("bad", "code", { inputs: {}, code: "throw new Error('nope')" });
  const g = graph([step("t", "trigger"), bad, step("after", "output", { value: "{{ steps.bad.error.message }}" })], [edge("t", "bad"), edge("bad", "after")]);
  const stopped = await run(g);
  assert.equal(stopped.outcome.status, "failed");
  assert.match(stopped.outcome.error!, /nope/);
  bad.onError = "continue";
  const continued = await run(g);
  assert.equal(continued.outcome.status, "succeeded");
  assert.equal(continued.outcome.output, "nope");
});

test("code step timeouts cover both sync loops and never-settling async work", async () => {
  for (const code of ["while (true) {}", "await new Promise(() => {}); return 1;"]) {
    const g = graph([step("t", "trigger"), step("slow", "code", { inputs: {}, code, timeoutMs: 100 })], [edge("t", "slow")]);
    const t0 = Date.now();
    const { outcome } = await run(g);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error!, /timed out/i);
    assert.ok(Date.now() - t0 >= 90, "failed because of the timeout, not earlier");
  }
});

test("code sandbox cannot reach the host process", async () => {
  const g = graph([step("t", "trigger"), step("x", "code", { inputs: {}, code: "return typeof process + ':' + typeof require;" })], [edge("t", "x")]);
  const { events } = await run(g);
  const done = events.find((e) => e.nodeId === "x" && e.type === "step.completed")!;
  assert.equal(done.data?.output, "undefined:undefined");
});

test("approval waits release their slot so other branches progress", async () => {
  let release!: (v: { decision: "approve" | "reject"; comment: string }) => void;
  const g = graph(
    [step("t", "trigger"), step("gate", "approval", { message: "ok?", details: null }), step("yes", "transform", { value: "approved" }), step("other", "transform", { value: "ran" }), step("no", "transform", { value: "rejected" })],
    [edge("t", "gate"), edge("t", "other"), edge("gate", "yes", "approve"), edge("gate", "no", "reject")],
  );
  const events: EngineEvent[] = [];
  const exec = new RunExecutor({
    runId: "r",
    graph: g,
    input: {},
    registry: createRegistry(),
    ai: new MockProvider(),
    concurrency: 1,
    emit: (e) => {
      events.push(e);
      if (e.type === "step.waiting") setTimeout(() => release({ decision: "approve", comment: "lgtm" }), 20);
    },
    waitForApproval: () => new Promise((r) => (release = r)),
  });
  const outcome = await exec.execute();
  assert.equal(outcome.status, "succeeded");
  const otherDone = events.findIndex((e) => e.nodeId === "other" && e.type === "step.completed");
  const resumed = events.findIndex((e) => e.type === "step.resumed");
  assert.ok(otherDone < resumed, "the other branch finished while the approval was pending");
  assert.deepEqual(trail(events, "no"), ["step.skipped"]);
});

test("seeded steps are not re-executed and keep their branch choice (fork/recovery)", async () => {
  const g = graph(
    [step("t", "trigger"), step("c", "condition", { test: "{{ true }}" }), step("a", "code", { inputs: {}, code: "return 'fresh'" }), step("b", "transform", { value: "{{ steps.a }}!" })],
    [edge("t", "c"), edge("c", "a", "true"), edge("a", "b")],
  );
  const seed = new Map([["c", { output: { result: false }, handles: ["false"] }]]);
  const { events } = await run(g, {}, { seed });
  assert.deepEqual(trail(events, "a"), ["step.skipped"], "seeded branch choice is honoured");
  const seed2 = new Map([["a", { output: "seeded" }]]);
  const r2 = await run(g, {}, { seed: seed2 });
  const b = r2.events.find((e) => e.nodeId === "b" && e.type === "step.completed")!;
  assert.equal(b.data?.output, "seeded!");
});

test("ai_route picks a branch via the model", async () => {
  const g = graph(
    [
      step("t", "trigger"),
      step("route", "ai_route", { text: "{{ input.text }}", branches: [{ name: "billing", description: "money" }, { name: "bug", description: "broken" }, { name: "other", description: "else" }] }),
      step("b1", "transform", { value: "billing" }),
      step("b2", "transform", { value: "bug" }),
    ],
    [edge("t", "route"), edge("route", "b1", "billing"), edge("route", "b2", "bug")],
  );
  const { events } = await run(g, { text: "There is a bug in checkout" });
  assert.deepEqual(trail(events, "b1"), ["step.skipped"]);
  assert.equal(trail(events, "b2").at(-1), "step.completed");
});

test("validation catches cycles, bad handles and non-upstream references", () => {
  const registry = createRegistry();
  const cyc = graph([step("t", "trigger"), step("a", "transform"), step("b", "transform")], [edge("t", "a"), edge("a", "b"), edge("b", "a")]);
  assert.ok(validateGraph(cyc, registry).some((i) => /Cycle/.test(i.message)));
  const badHandle = graph([step("t", "trigger"), step("c", "condition"), step("a", "transform")], [edge("t", "c"), edge("c", "a", "maybe")]);
  assert.ok(validateGraph(badHandle, registry).some((i) => /no branch 'maybe'/.test(i.message)));
  const sideways = graph(
    [step("t", "trigger"), step("a", "transform"), step("b", "transform", { value: "{{ steps.a }}" })],
    [edge("t", "a"), edge("t", "b")],
  );
  assert.ok(validateGraph(sideways, registry).some((i) => /not upstream/.test(i.message)));
});

test("validator warns when code reads an input that is not declared", () => {
  const g = graph([step("t", "trigger"), step("c", "code", { inputs: { numbers: "{{ input.n }}" }, code: "return inputs.nums.length + inputs.numbers.length;" })], [edge("t", "c")]);
  const warnings = validateGraph(g, createRegistry()).filter((i) => i.level === "warning");
  assert.deepEqual(warnings.map((w) => w.message), ["'c' reads inputs.nums, but its Inputs have no 'nums' field"]);
});

test("a run-level model fills blank AI step models and keeps cache entries per model", async () => {
  const ai = new MockProvider();
  const cache = new MemoryCache();
  const g = graph(
    [step("t", "trigger"), step("ask", "llm", { prompt: "hi", model: "", cache: true }), step("pinned", "llm", { prompt: "hi", model: "own-model", cache: false })],
    [edge("t", "ask"), edge("t", "pinned")],
  );
  await run(g, {}, { ai, cache, model: "big-model" });
  assert.deepEqual(ai.calls.map((c) => c.model).sort(), ["big-model", "own-model"], "blank model filled, explicit model kept");
  await run(g, {}, { ai, cache, model: "small-model" });
  assert.ok(ai.calls.some((c) => c.model === "small-model"), "a different run model misses the cache instead of reusing big-model's answer");
});
