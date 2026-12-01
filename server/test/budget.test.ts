/**
 * The token limit: it stops further calls, and a fan-out shares one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AiProvider, ChatRequest } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import type { JsonObject } from "../src/engine/types.ts";
import { totalUsage } from "../src/engine/usage.ts";
import { edge, graph, step } from "./helpers.ts";

/** Every answer: 100 tokens in, 10 out. */
function counting(): AiProvider & { calls: number } {
  return {
    name: "counting",
    defaultModel: "m",
    calls: 0,
    listModels: async () => ["m"],
    async chat(_req: ChatRequest) {
      this.calls++;
      await new Promise((r) => setTimeout(r, 5));
      return { text: "ok", model: "m", ms: 5, usage: { inputTokens: 100, outputTokens: 10 } };
    },
  };
}

async function runWith(config: JsonObject, build: (app: ReturnType<typeof createApp>, trigger: ReturnType<typeof step>) => void, input: JsonObject = {}) {
  const ai = counting();
  const app = createApp({ dbPath: ":memory:", ai, cron: false, modelSlots: 1 });
  try {
    build(app, step("t", "trigger", config));
    const r = app.manager.start({ workflowId: "wf", input });
    const outcome = await app.manager.waitFor(r.id);
    return { outcome, calls: ai.calls, usage: totalUsage(app.runs.events(r.id)) };
  } finally {
    await app.close();
  }
}

const chain = (app: ReturnType<typeof createApp>, trigger: ReturnType<typeof step>) =>
  void app.workflows.create({ id: "wf", name: "W", graph: graph([trigger, step("a", "llm", { prompt: "1" }), step("b", "llm", { prompt: "2" }), step("c", "llm", { prompt: "3" })], [edge("t", "a"), edge("a", "b"), edge("b", "c")]) });

test("no call starts once the limit is reached", async () => {
  const r = await runWith({ tokenLimit: 200 }, chain);
  assert.equal(r.outcome.status, "failed");
  assert.match(r.outcome.error!, /limit of 200 AI tokens \(220 used\)/);
  assert.equal(r.calls, 2);
});

test("without a limit, or within it, the run is unaffected", async () => {
  assert.equal((await runWith({}, chain)).outcome.status, "succeeded");
  assert.equal((await runWith({ tokenLimit: 100000 }, chain)).outcome.status, "succeeded");
});

test("a fan-out shares the parent's limit, including calls waiting their turn", async () => {
  const r = await runWith(
    { tokenLimit: 250 },
    (app, trigger) => {
      app.workflows.create({ id: "child", name: "C", graph: graph([step("t", "trigger"), step("a", "llm", { prompt: "{{ input.item }}" })], [edge("t", "a")]) });
      app.workflows.create({ id: "wf", name: "W", graph: graph([trigger, step("m", "map", { workflowId: "child", items: "{{ input.items }}", concurrency: 10 })], [edge("t", "m")]) });
    },
    { items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
  );
  assert.equal(r.outcome.status, "failed");
  assert.match(r.outcome.error!, /limit of 250/);
  assert.equal(r.calls, 3, "one call at a time: the third passes the limit and nothing after it starts");
});
