/**
 * The time and tokens totals.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AiProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { edge, graph, step } from "./helpers.ts";

const ai: AiProvider = { name: "counting", defaultModel: "m", listModels: async () => ["m"], chat: async () => ({ text: "ok", model: "m", ms: 1, usage: { inputTokens: 100, outputTokens: 10 } }) };

test("totals count each call once, under the workflow that made it", async () => {
  const app = createApp({ dbPath: ":memory:", ai, cron: false });
  try {
    app.workflows.create({ id: "child", name: "Child", graph: graph([step("t", "trigger"), step("a", "llm", { prompt: "{{ input.item }}" })], [edge("t", "a")]) });
    app.workflows.create({ id: "wf", name: "Parent", graph: graph([step("t", "trigger"), step("m", "map", { workflowId: "child", items: "{{ input.items }}" })], [edge("t", "m")]) });
    await app.manager.waitFor(app.manager.start({ workflowId: "wf", input: { items: [1, 2, 3] } }).id);
    const [child, parent] = app.spend();
    assert.equal(child!.id, "child");
    assert.equal(child!.runs, 3);
    assert.equal(child!.steps[0]!.runs, 3);
    assert.equal(child!.usage!.inputTokens, 300);
    assert.equal(parent!.runs, 1);
    assert.equal(parent!.usage, null, "the parent made no calls of its own");
    assert.deepEqual(parent!.steps.map((s) => s.name), ["m"]);
  } finally {
    await app.close();
  }
});
