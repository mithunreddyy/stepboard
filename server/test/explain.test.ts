/**
 * "Why did this fail?": only the step's own settings can be suggested, and nothing is applied.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { AiProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { edge, graph, step } from "./helpers.ts";

test("a suggestion is limited to the step's settings, quotes no secret and changes nothing", async () => {
  let asked = "";
  const ai: AiProvider = {
    name: "stub",
    defaultModel: "m",
    listModels: async () => ["m"],
    chat: async (req) => {
      asked = req.prompt;
      return { text: JSON.stringify({ explanation: "The code throws.", changes: { code: "return 1;", invented: "x", inputs: { v: "{{ secrets.token }}" } } }), model: "m", ms: 1 };
    },
  };
  const app = createApp({ dbPath: ":memory:", ai, cron: false });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const explain = async (id: string, body: object) => {
    const res = await fetch(`${base}/api/runs/${id}/explain`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  try {
    app.secrets.set("token", "hush-hush-value");
    app.workflows.create({ id: "wf", name: "W", graph: graph([step("t", "trigger"), step("c", "code", { inputs: { v: "{{ secrets.token }}" }, code: "throw new Error(inputs.v)" })], [edge("t", "c")]) });
    const run = app.manager.start({ workflowId: "wf", input: {} });
    await app.manager.waitFor(run.id);
    const r = await explain(run.id, { nodeId: "c" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.changes.map((c: any) => c.key), ["code"]);
    assert.equal(r.body.careful, true);
    assert.ok(!asked.includes("hush-hush-value"));
    assert.equal(app.workflows.get("wf")!.graph.nodes[1]!.config.code, "throw new Error(inputs.v)");
    assert.equal((await explain(run.id, { nodeId: "t" })).status, 409, "a step that didn't fail");
  } finally {
    await app.close();
  }
});
