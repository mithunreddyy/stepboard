/**
 * Workflow tests: saved from a run, report differences, and never run a workflow that acts.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { differences } from "../src/runs/checks.ts";
import { edge, graph, step } from "./helpers.ts";

test("differences name the places that changed", () => {
  assert.deepEqual(differences({ a: [1, 2], b: "x" }, { a: [1, 3], b: "x", c: true }), [
    { path: "a[1]", expected: 2, actual: 3 },
    { path: "c", expected: null, actual: true },
  ]);
  assert.deepEqual(differences("x", "x"), []);
});

test("a saved run is compared again after a change, and acting workflows are refused", async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const send = async (method: string, path: string, body?: object) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: (await res.json()) as any };
  };
  const g = (value: string) => graph([step("t", "trigger"), step("o", "output", { value })], [edge("t", "o")]);
  try {
    app.workflows.create({ id: "wf", name: "W", graph: g("{{ input.n }}") });
    const run = app.manager.start({ workflowId: "wf", input: { n: 5 } });
    await app.manager.waitFor(run.id);
    const saved = await send("POST", "/api/workflows/wf/checks", { runId: run.id, name: "five" });
    assert.equal(saved.status, 200);
    const path = `/api/workflows/wf/checks/${saved.body.id}/run`;
    assert.deepEqual((await send("POST", path)).body.differences, []);
    app.workflows.update("wf", { graph: g("{{ input.n * 2 }}") });
    assert.deepEqual((await send("POST", path)).body.differences, [{ path: "output", expected: 5, actual: 10 }]);

    app.workflows.update("wf", { graph: graph([step("t", "trigger"), step("p", "http", { method: "POST", url: "https://example.test" })], [edge("t", "p")]) });
    assert.equal((await send("GET", "/api/workflows/wf/checks")).body.allowed, false);
    assert.equal((await send("POST", path)).status, 409);
  } finally {
    await app.close();
  }
});
