/**
 * When a Map step fails, the child runs it still has going stop with it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import type { Json } from "../src/engine/types.ts";
import { edge, graph, step } from "./helpers.ts";

type App = ReturnType<typeof createApp>;

/** Items named "bad" fail after a moment; every other item waits for an approval. */
const child = graph(
  [step("start", "trigger"), step("check", "code", { inputs: { item: "{{ input.item }}" }, code: "if (inputs.item === 'bad') { const end = Date.now() + 200; while (Date.now() < end) {} throw new Error('bad item'); } return 1;" }), step("ok", "approval", { message: "Go?", details: {} })],
  [edge("start", "check"), edge("check", "ok")],
);

/** Runs a parent that maps `items` into `child`, then waits until every child has ended. */
async function runParent(items: string[], concurrency: number, check: (app: App, parent: { error: string }, children: string[]) => void) {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "child", name: "Child", graph: child });
    app.workflows.create({
      id: "wf",
      name: "Parent",
      graph: graph([step("start", "trigger"), step("each", "map", { items: "{{ input.items }}", workflowId: "child", concurrency })], [edge("start", "each")]),
    });
    const out = await app.manager.waitFor(app.manager.start({ workflowId: "wf", input: { items: items as Json } }).id);
    assert.equal(out.status, "failed");
    await settled(app);
    // Listed after they settle, so a child started late is counted too.
    const ids = app.runs.listForWorkflow("child", 20).map((r) => r.id);
    check(app, { error: out.error! }, ids);
  } finally {
    await app.close();
  }
}

/**
 * Waits until no child run is moving. One left behind would wait for its approval for ever, so
 * this gives up after a while and lets the assertions say what it found.
 */
async function settled(app: App): Promise<void> {
  const until = Date.now() + 5000;
  while (Date.now() < until && app.runs.listForWorkflow("child", 20).some((r) => ["queued", "running", "waiting"].includes(r.status))) await new Promise((r) => setTimeout(r, 20));
}

/** How many child runs ended in each status. */
function statuses(app: App, ids: string[]): Record<string, number> {
  const count: Record<string, number> = {};
  for (const id of ids) count[app.runs.get(id)!.status] = (count[app.runs.get(id)!.status] ?? 0) + 1;
  return count;
}

test("a failed item cancels the other child runs and starts no more", { timeout: 20_000 }, () =>
  runParent(["bad", "a", "b", "c", "d"], 2, (app, parent, ids) => {
    assert.match(parent.error, /bad item/, "the error names the child's failure, not 'Cancelled'");
    assert.deepEqual(statuses(app, ids), { failed: 1, cancelled: 1 });
    assert.deepEqual(app.approvals.list("pending"), []);
  }),
);

test("a failure in another branch cancels the Map step's child runs", { timeout: 20_000 }, async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "child", name: "Child", graph: child });
    app.workflows.create({
      id: "wf",
      name: "Parent",
      graph: graph(
        [step("start", "trigger"), step("each", "map", { items: "{{ input.items }}", workflowId: "child" }), step("boom", "code", { inputs: {}, code: "const end = Date.now() + 300; while (Date.now() < end) {} throw new Error('boom')" })],
        [edge("start", "each"), edge("start", "boom")],
      ),
    });
    const out = await app.manager.waitFor(app.manager.start({ workflowId: "wf", input: { items: ["a", "b"] } }).id);
    assert.match(out.error!, /boom/);
    await settled(app);
    assert.deepEqual(statuses(app, app.runs.listForWorkflow("child", 20).map((r) => r.id)), { cancelled: 2 });
  } finally {
    await app.close();
  }
});

test("no child run starts for a step that has already stopped", { timeout: 5000 }, async () => {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "child", name: "Child", graph: child });
    const manager = app.manager as unknown as { runChild(parent: string, workflow: string, input: Json, signal: AbortSignal, model: null): Promise<Json> };
    await assert.rejects(manager.runChild("gone", "child", { item: "a" }, AbortSignal.abort(new Error("stopped")), null), /stopped/);
    assert.equal(app.runs.listForWorkflow("child", 20).length, 0);
  } finally {
    await app.close();
  }
});
