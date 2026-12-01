/**
 * Export, import and version history.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp, type AppOptions } from "../src/app.ts";
import { edge, graph, step } from "./helpers.ts";

type App = ReturnType<typeof createApp>;

async function withApi(check: (app: App, send: (method: string, path: string, body?: unknown) => Promise<any>) => Promise<void>, extra: Partial<AppOptions> = {}) {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false, ...extra });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  try {
    await check(app, async (method, path, body) => (await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })).json());
  } finally {
    await app.close();
  }
}

const g = (value: string, extra = {}) => graph([step("t", "trigger", extra), step("o", "output", { value })], [edge("t", "o")]);

test("an exported workflow imports again, without secret values and with its schedule off", () =>
  withApi(async (app, send) => {
    app.secrets.set("token", "super-secret-value");
    app.workflows.create({ id: "wf", name: "Mine", graph: g("Bearer super-secret-value", { kind: "schedule", cron: "0 9 * * *" }) });
    const file = await send("GET", "/api/workflows/wf/export");
    assert.ok(!JSON.stringify(file).includes("super-secret-value"));
    const again = await send("POST", "/api/workflows/import", file);
    assert.notEqual(again.workflow.id, "wf", "a taken id gets a new one");
    assert.equal(again.workflow.enabled, false);
    assert.match(again.warnings.join(), /switched off/);
    app.workflows.delete("wf");
    assert.equal((await send("POST", "/api/workflows/import", file)).workflow.id, "wf", "a free id is kept");
  }));

test("import says what is missing and refuses what isn't a workflow", () =>
  withApi(async (_app, send) => {
    const r = await send("POST", "/api/workflows/import", { name: "x", graph: graph([step("t", "trigger"), step("m", "map", { items: "{{ input.items }}", workflowId: "elsewhere" }), step("o", "output", { value: "{{ secrets.nope }}" })], [edge("t", "m"), edge("m", "o")]) });
    assert.match(r.warnings.join(" | "), /nope/);
    assert.match(r.warnings.join(" | "), /elsewhere/);
    assert.match((await send("POST", "/api/workflows/import", { graph: {} })).error, /isn't a workflow/);
  }));

test("an edit can be taken back, and so can taking it back", () =>
  withApi(async (app, send) => {
    app.workflows.create({ id: "wf", name: "W", graph: g("one") });
    app.workflows.update("wf", { graph: g("two") });
    app.workflows.update("wf", { graph: g("three") });
    let list = await send("GET", "/api/workflows/wf/versions");
    assert.deepEqual(list.map((v: any) => v.version), [1], "a burst of saves keeps the state before it");
    assert.deepEqual(list[0].changed, ["o"]);
    const back = await send("POST", "/api/workflows/wf/versions/1/restore");
    assert.equal(back.graph.nodes[1].config.value, "one");
    assert.equal(back.version, 4);
    list = await send("GET", "/api/workflows/wf/versions");
    const kept = list.find((v: any) => v.version === 3);
    assert.ok(kept);
    assert.equal((await send("POST", "/api/workflows/wf/versions/3/restore")).graph.nodes[1].config.value, "three");
  }));
