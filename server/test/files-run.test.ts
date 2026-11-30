/**
 * Files inside runs: templates read linked files, a run freezes the versions it reads (through
 * replace, delete and a restart), validation catches unlinked and missing files, and caching
 * follows the file's text.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { validateGraph } from "../src/engine/graph.ts";
import type { WorkflowGraph } from "../src/engine/types.ts";
import { buildReport } from "../src/report/model.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { edge, graph, step } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "stepboard-files-run-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Trigger, then a transform reading the resume, then an output; linked to `files`. */
function reader(files: string[] = ["resume"], value = "{{ files.resume.text }}"): WorkflowGraph {
  return { ...graph([step("start", "trigger"), step("read", "transform", { value }), step("out", "output", { value: "{{ steps.read }}" })], [edge("start", "read"), edge("read", "out")]), files };
}

function app(db = join(dir, `r${n++}.db`)) {
  return createApp({ dbPath: db, ai: new MockProvider(), cron: false });
}

test("a template reads a linked file and the run records its version", async () => {
  const a = app();
  try {
    a.files.put("resume", "cv.txt", enc("Jane Doe, data engineer"));
    a.workflows.create({ id: "wf", name: "W", graph: reader() });
    const r = a.manager.start({ workflowId: "wf", input: {} });
    const out = await a.manager.waitFor(r.id);
    assert.equal(out.status, "succeeded");
    assert.equal(out.output, "Jane Doe, data engineer");
    const started = a.runs.events(r.id).find((e) => e.type === "run.started")!;
    assert.deepEqual(started.data?.files, [{ name: "resume", hash: sha("Jane Doe, data engineer") }]);
  } finally {
    await a.close();
  }
});

test("reading a file the workflow does not link is a validation error", () => {
  const issues = validateGraph(reader([], "{{ files.resume.text }}"), createRegistry());
  assert.ok(issues.some((i) => i.level === "error" && i.nodeId === "read" && i.message === "Step reads files.resume, but this workflow does not use that file"));
  const bracket = validateGraph(reader([], "{{ files['cv'].text }}"), createRegistry());
  assert.ok(bracket.some((i) => i.message === "Step reads files.cv, but this workflow does not use that file"));
  assert.ok(!validateGraph(reader(), createRegistry()).some((i) => i.message.includes("does not use")));
});

test("a linked file missing from the library is a validation error, and the run fails with it", async () => {
  const missing = validateGraph(reader(), createRegistry(), undefined, new Set(["other"]));
  assert.ok(missing.some((i) => i.level === "error" && i.message === "File 'resume' is not in the library"));
  const a = app();
  try {
    a.workflows.create({ id: "wf", name: "W", graph: reader() });
    const out = await a.manager.waitFor(a.manager.start({ workflowId: "wf", input: {} }).id);
    assert.equal(out.status, "failed");
    assert.match(out.error!, /File 'resume' is not in the library/);
  } finally {
    await a.close();
  }
});

test("a run waiting for approval keeps its file version through replace, delete and restart", async () => {
  const db = join(dir, "wait.db");
  const g: WorkflowGraph = {
    ...graph(
      [step("start", "trigger"), step("ok", "approval", { message: "Send?", details: {} }), step("read", "transform", { value: "{{ files.resume.text }}" }), step("out", "output", { value: "{{ steps.read }}" })],
      [edge("start", "ok"), edge("ok", "read", "approve"), edge("read", "out")],
    ),
    files: ["resume"],
  };
  const first = app(db);
  first.files.put("resume", "cv.txt", enc("old resume"));
  first.workflows.create({ id: "wf", name: "W", graph: g });
  const r = first.manager.start({ workflowId: "wf", input: {} });
  for (let i = 0; i < 100 && first.runs.get(r.id)!.status !== "waiting"; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(first.runs.get(r.id)!.status, "waiting");
  first.files.put("resume", "cv2.txt", enc("new resume"), { replace: true });
  first.files.delete("resume");
  await first.close();

  const second = app(db);
  try {
    second.manager.decide(r.id, "ok", "approve");
    const out = await second.manager.waitFor(r.id);
    assert.equal(out.status, "succeeded");
    assert.equal(out.output, "old resume");
  } finally {
    await second.close();
  }
});

test("a fork reads the current version", async () => {
  const a = app();
  try {
    a.files.put("resume", "cv.txt", enc("v1"));
    a.workflows.create({ id: "wf", name: "W", graph: reader() });
    const r = a.manager.start({ workflowId: "wf", input: {} });
    await a.manager.waitFor(r.id);
    a.files.saveText("resume", "v2");
    const fork = a.manager.fork(r.id, "read");
    assert.equal((await a.manager.waitFor(fork.id)).output, "v2");
  } finally {
    await a.close();
  }
});

test("a step reading files misses the cache after the text changes", async () => {
  const a = app();
  try {
    a.files.put("resume", "cv.txt", enc("v1"));
    a.workflows.create({ id: "wf", name: "W", graph: reader() });
    const cached = async () => {
      const r = a.manager.start({ workflowId: "wf", input: {} });
      await a.manager.waitFor(r.id);
      return a.runs.events(r.id).find((e) => e.type === "step.completed" && e.nodeId === "read")!.data?.cached === true;
    };
    assert.equal(await cached(), false);
    assert.equal(await cached(), true);
    a.files.saveText("resume", "v2");
    assert.equal(await cached(), false);
  } finally {
    await a.close();
  }
});

test("the report lists the files a run read", async () => {
  const a = app();
  try {
    a.files.put("resume", "cv.txt", enc("text"));
    a.workflows.create({ id: "wf", name: "W", graph: reader() });
    const r = a.manager.start({ workflowId: "wf", input: {} });
    await a.manager.waitFor(r.id);
    const report = buildReport(a.runs.get(r.id)!, a.runs.events(r.id), "W");
    assert.deepEqual(report.files, [{ name: "resume", hash: sha("text") }]);
    assert.ok(report.meta.some(([k, v]) => k === "Files" && v === `resume (${sha("text").slice(0, 12)})`));
  } finally {
    await a.close();
  }
});

test("graph.files round-trips through the workflow repo", () => {
  const a = app();
  try {
    const wf = a.workflows.create({ name: "W", graph: reader(["resume", "jobs"]) });
    assert.deepEqual(a.workflows.get(wf.id)!.graph.files, ["resume", "jobs"]);
    assert.deepEqual(a.workflows.update(wf.id, { graph: reader(["jobs"]) }).graph.files, ["jobs"]);
  } finally {
    void a.close();
  }
});

test("prose and code that mention files are not file reads", () => {
  const g = graph(
    [
      step("start", "trigger"),
      step("ask", "llm", { prompt: "Compare the two files. Return JSON with {{ input.x }}" }),
      step("calc", "code", { inputs: {}, code: "const files = [1, 2]; return files.length" }),
    ],
    [edge("start", "ask"), edge("ask", "calc")],
  );
  const issues = validateGraph(g, createRegistry());
  assert.deepEqual(issues.filter((i) => i.message.includes("does not use that file")), []);
});
