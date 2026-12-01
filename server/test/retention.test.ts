/** Old runs and cached results are deleted so the database stops growing. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp, type AppOptions } from "../src/app.ts";
import { edge, graph, step } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "stepboard-retention-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function boot(name: string, retention: AppOptions["retention"]) {
  const app = createApp({ dbPath: join(dir, name), ai: new MockProvider(), cron: false, retention });
  const make = (wfName: string, middle: ReturnType<typeof step>) => app.workflows.create({ name: wfName, graph: graph([step("t", "trigger"), middle], [edge("t", middle.id)]) });
  const run = async (workflowId: string, input: object = {}) => {
    const { id } = app.manager.start({ workflowId, input: input as any, useCache: false });
    await app.manager.waitFor(id);
    return id;
  };
  return { app, make, run };
}

test("keeps the newest runs and recent failures, and removes child runs with their parent", async () => {
  const { app, make, run } = boot("keep.db", { keepRuns: 3, keepFailed: 1, cacheBytes: 1e9 });
  const child = make("child", step("c", "code", { code: "return 1", inputs: {} }));
  const parent = make("parent", step("m", "map", { workflowId: child.id, items: "{{ input.items }}" }));
  const failing = await run(parent.id, { items: "not a list" });
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push(await run(parent.id, { items: [1, 2] }));
  const childrenBefore = app.runs.listForWorkflow(child.id, 100).length;
  await app.prune();
  assert.deepEqual(app.runs.listForWorkflow(parent.id, 100).map((r) => r.id).sort(), [failing, ...ids.slice(2)].sort());
  assert.equal(childrenBefore, 10);
  assert.equal(app.runs.listForWorkflow(child.id, 100).length, 6, "children of kept runs stay");
  assert.equal(app.runs.events(ids[0]!).length, 0);
  await app.close();
});

test("a run waiting for approval is never deleted", async () => {
  const { app, make, run } = boot("waiting.db", { keepRuns: 1, keepFailed: 0, cacheBytes: 1e9 });
  const wf = make("approve", step("a", "approval", { message: "ok?" }));
  const waiting = app.manager.start({ workflowId: wf.id }).id;
  await new Promise((r) => setTimeout(r, 50));
  const other = make("quick", step("c", "code", { code: "return 1", inputs: {} }));
  const newer = app.manager.start({ workflowId: wf.id }).id;
  await run(other.id);
  await new Promise((r) => setTimeout(r, 50));
  await app.prune();
  assert.ok(app.runs.get(waiting) && app.runs.get(newer));
  await app.close();
});

test("the file stops growing, and the cache stays under its limit", async () => {
  const { app, make, run } = boot("size.db", { keepRuns: 10, keepFailed: 0, cacheBytes: 500_000 });
  const wf = make("big", step("c", "code", { code: "return 'x'.repeat(200000)", inputs: {} }));
  const size = () => statSync(join(dir, "size.db")).size;
  for (let i = 0; i < 20; i++) await run(wf.id);
  await app.prune();
  const early = size();
  for (let i = 0; i < 40; i++) {
    await run(wf.id);
    if (i % 5 === 4) await app.prune();
  }
  await app.prune();
  assert.ok(size() < early * 1.5, `grew from ${early} to ${size()}`);
  // Different code means different cache entries; only the most recently used fit.
  for (let i = 0; i < 6; i++) {
    const w = make("cached" + i, step("c", "code", { code: `return 'y'.repeat(200000) + ${i}`, inputs: {} }));
    await app.manager.waitFor(app.manager.start({ workflowId: w.id }).id);
  }
  await app.prune();
  assert.ok(app.cacheSize() <= 500_000, `cache holds ${app.cacheSize()}`);
  assert.ok(app.cacheSize() > 0);
  await app.close();
});

test("keepRuns 0 keeps everything", async () => {
  const { app, make, run } = boot("off.db", { keepRuns: 0, keepFailed: 0, cacheBytes: 0 });
  const wf = make("q", step("c", "code", { code: "return 1", inputs: {} }));
  for (let i = 0; i < 4; i++) await run(wf.id);
  await app.prune();
  assert.equal(app.runs.listForWorkflow(wf.id, 100).length, 4);
  await app.close();
});
