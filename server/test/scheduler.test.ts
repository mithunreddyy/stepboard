/**
 * The dynamic, model-aware scheduler inside one run: AI steps wait in the shared lane without
 * holding a run slot, lane time is exempt from step timeouts, ranks follow what has happened, and
 * cached steps go first.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockProvider, type AiProvider, type ChatRequest } from "../src/ai/provider.ts";
import { MemoryCache } from "../src/engine/cache.ts";
import { RunExecutor, type ExecutorOptions } from "../src/engine/executor.ts";
import { liveWeight } from "../src/engine/graph.ts";
import { ModelLane } from "../src/engine/lane.ts";
import type { EngineEvent, WorkflowGraph } from "../src/engine/types.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { edge, graph, step } from "./helpers.ts";

/** A mock model that answers after `ms`. */
function slow(ms: number) {
  const base = new MockProvider();
  const calls: ChatRequest[] = [];
  const ai: AiProvider = {
    name: "slow",
    defaultModel: base.defaultModel,
    listModels: () => base.listModels(),
    chat: async (req) => {
      calls.push(req);
      await new Promise((r) => setTimeout(r, ms));
      return base.chat(req);
    },
  };
  return { ai, calls };
}

/** Runs a graph and returns the events with their times. */
async function run(g: WorkflowGraph, extra: Partial<ExecutorOptions>) {
  const events: (EngineEvent & { at: number })[] = [];
  const t0 = Date.now();
  const exec = new RunExecutor({ runId: "r", graph: g, input: {}, registry: createRegistry(), ai: new MockProvider(), emit: (e) => events.push({ ...e, at: Date.now() - t0 }), ...extra });
  const outcome = await exec.execute();
  return { outcome, events, ms: Date.now() - t0, exec };
}
const at = (events: (EngineEvent & { at: number })[], type: string, id: string) => events.find((e) => e.type === type && e.nodeId === id)!.at;

test("an AI step waiting for the model does not hold a run slot", async () => {
  const lane = new ModelLane(1);
  const hold = await lane.acquire({ priority: 0, interactive: false });
  setTimeout(() => hold.release(), 80);
  const g = graph([step("t", "trigger"), step("ask", "llm", { prompt: "x" }), step("wait", "delay", { ms: 20 })], [edge("t", "ask"), edge("t", "wait")]);
  const { events } = await run(g, { lane, concurrency: 1, ai: slow(5).ai, weightOf: (n) => (n.id === "ask" ? 1000 : 10) });
  assert.ok(at(events, "step.completed", "wait") < at(events, "step.completed", "ask"));
});

test("time in the lane does not count toward the step timeout, but the model call does", async () => {
  const g = graph([step("t", "trigger"), step("ask", "llm", { prompt: "x" })], [edge("t", "ask")]);
  const lane = new ModelLane(1);
  const hold = await lane.acquire({ priority: 0, interactive: false });
  setTimeout(() => hold.release(), 100);
  const ok = await run(g, { lane, stepTimeoutMs: 50, ai: slow(10).ai });
  assert.equal(ok.outcome.status, "succeeded", ok.outcome.error);
  const hung = await run(g, { lane: new ModelLane(1), stepTimeoutMs: 50, ai: slow(200).ai });
  assert.equal(hung.outcome.status, "failed");
  assert.match(hung.outcome.error!, /Step timed out after 50 ms/);
});

test("cancelling a run removes its waiting AI steps from the lane", async () => {
  const lane = new ModelLane(1);
  const hold = await lane.acquire({ priority: 0, interactive: false });
  const model = slow(5);
  const g = graph([step("t", "trigger"), step("ask", "llm", { prompt: "x" })], [edge("t", "ask")]);
  const exec = new RunExecutor({ runId: "r", graph: g, input: {}, registry: createRegistry(), ai: model.ai, emit: () => {}, lane });
  const done = exec.execute();
  for (let i = 0; i < 100 && lane.waiting === 0; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(lane.waiting, 1);
  exec.cancel();
  assert.equal((await done).status, "cancelled");
  assert.equal(lane.waiting, 0);
  hold.release();
  assert.equal(model.calls.length, 0);
});

test("laneWaitMs is recorded and the Waited line is logged", async () => {
  const lane = new ModelLane(1);
  const hold = await lane.acquire({ priority: 0, interactive: false });
  setTimeout(() => hold.release(), 1100);
  const g = graph([step("t", "trigger"), step("ask", "llm", { prompt: "x" })], [edge("t", "ask")]);
  const { events } = await run(g, { lane });
  const done = events.find((e) => e.type === "step.completed" && e.nodeId === "ask")!;
  assert.ok(Number(done.data?.laneWaitMs) >= 1000);
  assert.ok(events.some((e) => e.type === "step.log" && e.data?.message === "Waited 1 s for the model (0 ahead)"));
});

test("liveWeight", () => {
  assert.equal(liveWeight(100, "running", 95, false), 10);
  assert.equal(liveWeight(100, "running", 20, false), 80);
  assert.equal(liveWeight(100, "done", 0, false), 0);
  assert.equal(liveWeight(100, "ready", 0, true), 1);
  assert.equal(liveWeight(100, "pending", 0, false), 100);
});

test("a cached ready step runs before a heavier one", async () => {
  const cache = new MemoryCache();
  const g = graph([step("t", "trigger"), step("p", "transform", { value: { a: 1 } }), step("q", "delay", { ms: 30 })], [edge("t", "p"), edge("t", "q")]);
  const weightOf = (n: { id: string }) => (n.id === "q" ? 500 : 50);
  await run(g, { cache, concurrency: 1, weightOf });
  const { events } = await run(g, { cache, concurrency: 1, weightOf });
  assert.equal(events.find((e) => e.type === "step.completed" && e.nodeId === "p")!.data?.cached, true);
  assert.ok(at(events, "step.completed", "p") <= at(events, "step.started", "q"));
});

test("a mixed workflow finishes sooner with the lane", async () => {
  const g = graph(
    [step("t", "trigger"), step("a1", "llm", { prompt: "one" }), step("a2", "llm", { prompt: "two" }), step("d1", "delay", { ms: 40 }), step("d2", "delay", { ms: 40 }), step("d3", "delay", { ms: 40 })],
    [edge("t", "a1"), edge("a1", "a2"), edge("t", "d1"), edge("t", "d2"), edge("t", "d3")],
  );
  const weightOf = (n: { id: string }) => (n.id.startsWith("a") ? 60 : 40);
  const without = await run(g, { concurrency: 1, ai: slow(60).ai, weightOf });
  const withLane = await run(g, { concurrency: 1, ai: slow(60).ai, weightOf, lane: new ModelLane(1) });
  assert.equal(withLane.outcome.status, "succeeded");
  assert.ok(withLane.ms < without.ms * 0.75, `with lane ${withLane.ms} ms, without ${without.ms} ms`);
});

test("without AI steps, the start order is the same with or without a lane", async () => {
  const g = graph(
    [step("t", "trigger"), step("x", "delay", { ms: 5 }), step("y", "delay", { ms: 5 }), step("z", "delay", { ms: 5 }), step("w", "delay", { ms: 5 })],
    [edge("t", "x"), edge("t", "y"), edge("x", "z"), edge("t", "w")],
  );
  const weightOf = (n: { id: string }) => ({ x: 10, y: 50, z: 100, w: 30 })[n.id] ?? 1;
  const order = (events: EngineEvent[]) => events.filter((e) => e.type === "step.started").map((e) => e.nodeId);
  const a = await run(g, { concurrency: 1, weightOf });
  const b = await run(g, { concurrency: 1, weightOf, lane: new ModelLane(1) });
  assert.deepEqual(order(b.events), order(a.events));
});
