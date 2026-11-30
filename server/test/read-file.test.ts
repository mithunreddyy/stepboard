/**
 * The Read file step (text, CSV/JSON data, described fields checked against a shape, caching by
 * file version) and drafting fields from a description.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { validateGraph } from "../src/engine/graph.ts";
import type { Json, JsonObject, WorkflowGraph } from "../src/engine/types.ts";
import { draftSchema } from "../src/files/draft.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { edge, graph, step } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const SKILLS = { type: "object", required: ["skills"], properties: { skills: { type: "array", items: { type: "string" } } } };

/** A mock that gives the scripted answers in order (the last one repeats). */
function scripted(answers: string[]) {
  const ai = new MockProvider();
  let i = 0;
  ai.respondWith(() => true, () => answers[Math.min(i++, answers.length - 1)]!);
  return ai;
}

/** Trigger, Read file, output; linked to `files`. */
function reader(config: JsonObject, files = ["resume"]): WorkflowGraph {
  return { ...graph([step("start", "trigger"), step("rf", "read_file", { file: "resume", describe: "", schema: null, model: "", ...config }), step("out", "output", { value: "{{ steps.rf }}" })], [edge("start", "rf"), edge("rf", "out")]), files };
}

/** An app with one file and one workflow; `run()` starts it and returns the output and the run id. */
function setup(ai: MockProvider, file: [string, string], config: JsonObject, files?: string[]) {
  const app = createApp({ dbPath: ":memory:", ai, cron: false });
  app.files.put("resume", file[0], enc(file[1]));
  app.workflows.create({ id: "wf", name: "W", graph: reader(config, files) });
  const run = async () => {
    const r = app.manager.start({ workflowId: "wf", input: {} });
    const out = await app.manager.waitFor(r.id);
    return { out, id: r.id };
  };
  return { app, run };
}

test("reads text without a model", async () => {
  const ai = new MockProvider();
  const { app, run } = setup(ai, ["cv.md", "# Jane"], {});
  try {
    const { out } = await run();
    assert.equal(out.status, "succeeded");
    assert.deepEqual(out.output, { text: "# Jane", file: { name: "resume", hash: sha("# Jane") } });
    assert.equal(ai.calls.length, 0);
  } finally {
    await app.close();
  }
});

test("CSV returns rows without a model, even with a description", async () => {
  const ai = new MockProvider();
  const { app, run } = setup(ai, ["jobs.csv", "title\nEngineer\n"], { describe: "the titles" });
  try {
    const { out } = await run();
    assert.deepEqual((out.output as JsonObject).data, [{ title: "Engineer" }]);
    assert.equal(ai.calls.length, 0);
  } finally {
    await app.close();
  }
});

test("described fields are checked and re-asked", async () => {
  const ai = scripted(['{"skills":"TypeScript"}', '{"skills":["TypeScript","SQL"]}']);
  const { app, run } = setup(ai, ["cv.txt", "Skills: TypeScript, SQL"], { describe: "My skills", schema: SKILLS });
  try {
    const { out } = await run();
    assert.equal(out.status, "succeeded");
    assert.deepEqual(out.output, { data: { skills: ["TypeScript", "SQL"] }, file: { name: "resume", hash: sha("Skills: TypeScript, SQL") } });
    assert.equal(ai.calls.length, 2);
    assert.ok(ai.calls[0]!.prompt.startsWith("My skills"));
    assert.match(ai.calls[0]!.prompt, /Skills: TypeScript, SQL/);
    assert.match(ai.calls[1]!.prompt, /\$\.skills: expected array, got string/);
  } finally {
    await app.close();
  }
});

test("without fields the answer only has to be JSON", async () => {
  const ai = scripted(["not json", '{"anything":1}']);
  const { app, run } = setup(ai, ["cv.txt", "x"], { describe: "Summarise" });
  try {
    const { out } = await run();
    assert.deepEqual((out.output as JsonObject).data, { anything: 1 });
    assert.equal(ai.calls.length, 2);
  } finally {
    await app.close();
  }
});

test("long files are cut to 24000 characters and logged", async () => {
  const ai = scripted(['{"skills":[]}']);
  const { app, run } = setup(ai, ["cv.txt", "a".repeat(30_000)], { describe: "My skills", schema: SKILLS });
  try {
    const { id } = await run();
    const prompt = ai.calls[0]!.prompt;
    assert.ok(prompt.includes("a".repeat(24_000)) && !prompt.includes("a".repeat(24_001)));
    assert.ok(app.runs.events(id).some((e) => e.type === "step.log" && e.data?.message === "Sent the first 24000 of 30000 characters to the model"));
  } finally {
    await app.close();
  }
});

test("an unchanged file is answered once across runs; a replaced file is asked again", async () => {
  const ai = scripted(['{"skills":["TS"]}']);
  const { app, run } = setup(ai, ["cv.txt", "v1"], { describe: "My skills", schema: SKILLS });
  try {
    await run();
    await run();
    assert.equal(ai.calls.length, 1);
    app.files.put("resume", "cv.txt", enc("v2"), { replace: true });
    await run();
    assert.equal(ai.calls.length, 2);
  } finally {
    await app.close();
  }
});

test("a file the workflow does not link is an error", async () => {
  const issues = validateGraph(reader({}, []), createRegistry());
  assert.ok(issues.some((i) => i.level === "error" && i.nodeId === "rf" && i.message === "Read file: 'resume' is not one of this workflow's files"));
  const bad = validateGraph(reader({ describe: "x", schema: { type: "text" } }), createRegistry());
  assert.ok(bad.some((i) => i.message === "Fields: $.type: unknown type 'text'"));
  const { app, run } = setup(new MockProvider(), ["cv.txt", "x"], {}, []);
  try {
    const { out } = await run();
    assert.equal(out.status, "failed");
    assert.match(out.error!, /Read file: 'resume' is not one of this workflow's files/);
  } finally {
    await app.close();
  }
});

test("draftSchema returns a checked schema and re-asks once", async () => {
  const good = { type: "object", properties: { skills: { type: "array", items: { type: "string" } } }, required: ["skills"] };
  const ai = scripted(['{"type":"text"}', JSON.stringify(good)]);
  assert.deepEqual(await draftSchema(ai, "My skills", { sample: "Skills: TS" }), good);
  assert.equal(ai.calls.length, 2);
  assert.match(ai.calls[0]!.prompt, /My skills/);
  assert.match(ai.calls[0]!.prompt, /Skills: TS/);
  assert.match(ai.calls[1]!.prompt, /unknown type 'text'/);
  await assert.rejects(draftSchema(scripted(['{"type":"text"}']), "x", {}), /Could not draft fields: \$\.type: unknown type 'text'/);
});

test("draftSchema refuses an answer that is data instead of a schema", async () => {
  const good = { type: "object", properties: { skills: { type: "array" } } };
  const ai = scripted(['{"skills":["TS"],"years":6}', JSON.stringify(good)]);
  assert.deepEqual(await draftSchema(ai, "My skills", {}), good);
  assert.match(ai.calls[1]!.prompt, /\$: a schema needs "type": "object" and at least one entry in "properties"/);
  await assert.rejects(draftSchema(scripted(['{"result":"x"}']), "x", {}), /Could not draft fields: \$: a schema needs/);
});

test("draft-schema route", async () => {
  const ai = scripted(['{"type":"object","properties":{"name":{"type":"string"}}}']);
  const app = createApp({ dbPath: ":memory:", ai, cron: false });
  try {
    app.files.put("resume", "cv.txt", enc("Jane Doe"));
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/api/files/draft-schema`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ description: "My name", file: "resume" }) });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()) as Json, { schema: { type: "object", properties: { name: { type: "string" } } } });
    assert.match(ai.calls[0]!.prompt, /Jane Doe/);
  } finally {
    await app.close();
  }
});
