/**
 * The job search examples end to end: a stub freehire API, the mock model and an uploaded resume.
 * Search scores new postings and sends strong matches to Approvals; nothing is carded twice.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { addExamples, createApp } from "../src/app.ts";
import { openDatabase } from "../src/db/database.ts";
import { WorkflowRepo } from "../src/db/repositories.ts";
import type { Json, JsonObject } from "../src/engine/types.ts";

const EXAMPLES = join(import.meta.dirname, "..", "..", "examples");
const enc = (s: string) => new TextEncoder().encode(s);

/** A freehire-shaped posting. */
function posting(slug: string, title: string, over: JsonObject = {}): JsonObject {
  return {
    public_slug: slug,
    title,
    company: `Co ${slug}`,
    location: "Pune",
    countries: ["in"],
    work_mode: "onsite",
    skills: ["python", "spark"],
    reality: { class: "fresh", fake_freshness: false },
    apply_url: `https://example.test/go/${slug}`,
    posted_at: "2026-11-30T00:00:00Z",
    description: `${title} role. Python and Spark.`,
    ...over,
  };
}

/** A model that reads the resume, scores "Data Engineer" titles 85 and others 40, and writes letters. */
function model(opts: { failScoring?: boolean; failLetter?: boolean } = {}) {
  const ai = new MockProvider();
  ai.respondWith((p) => p.includes("skills as lowercase"), () => JSON.stringify({ skills: ["python", "spark", "sql"], years: 5, titles: ["Data Engineer"] }));
  ai.respondWith(
    (p) => p.includes("Score how well"),
    (p) => {
      if (opts.failScoring) throw new Error("model offline");
      return JSON.stringify({ score: /Title: .*Data Engineer/.test(p) ? 85 : 40, reasons: ["fits"], missing_skills: [] });
    },
  );
  ai.respondWith(
    (p) => p.includes("cover letter"),
    () => {
      if (opts.failLetter) throw new Error("ollama down");
      return "Dear hiring team, ...";
    },
  );
  return ai;
}

/** An app with the examples, a resume, and a stub freehire answering with `body()`. */
async function setup(body: () => Json, ai = model()) {
  const stub = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body()));
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const app = createApp({ dbPath: ":memory:", ai, cron: false, examplesDir: EXAMPLES });
  app.files.put("resume", "cv.txt", enc("Jane Doe. Data Engineer, 5 years. Python, Spark, SQL."));
  const sample = app.workflows.get("wf_job_search")!.graph.nodes.find((n) => n.type === "trigger")!.config.sampleInput as JsonObject;
  const input = { ...sample, api_base: `http://127.0.0.1:${(stub.address() as AddressInfo).port}` };
  const search = async () => {
    const r = app.manager.start({ workflowId: "wf_job_search", input });
    const out = await app.manager.waitFor(r.id);
    return { id: r.id, out };
  };
  /** Waits until the started application runs have settled into Approvals. */
  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      if (!app.runs.listForWorkflow("wf_job_application").some((r) => r.status === "queued" || r.status === "running")) break;
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const close = async () => {
    await app.close();
    stub.close();
  };
  return { app, search, settle, close, ai };
}

const feed = (jobs: JsonObject[], meta: JsonObject = {}) => () => ({ data: jobs, meta: { total: jobs.length, limit: 40, offset: 0, ...meta } }) as Json;

test("the search scores new postings and sends strong matches to Approvals", async () => {
  const s = await setup(feed([posting("a", "Data Engineer"), posting("b", "Data Analyst"), posting("c", "Senior Data Engineer")]));
  try {
    const { out } = await s.search();
    assert.equal(out.status, "succeeded", out.error);
    await s.settle();
    const cards = s.app.approvals.list("pending").map((a) => a.message).sort();
    assert.deepEqual(cards, ["Data Engineer at Co a (85/100)", "Senior Data Engineer at Co c (85/100)"]);
    const summary = out.output as JsonObject;
    assert.equal(summary.scored, 3);
    assert.equal(summary.matched, 2);
  } finally {
    await s.close();
  }
});

test("a second search over the same postings starts nothing new", async () => {
  const s = await setup(feed([posting("a", "Data Engineer")]));
  try {
    await s.search();
    await s.settle();
    const { out } = await s.search();
    assert.equal(out.status, "succeeded", out.error);
    await s.settle();
    assert.equal(s.app.approvals.list("pending").length, 1);
    assert.equal((out.output as JsonObject).new, 0);
  } finally {
    await s.close();
  }
});

test("the same posting never gets two cards", async () => {
  const s = await setup(feed([]));
  try {
    const item = { job: posting("a", "Data Engineer"), score: 85, reasons: ["fits"], missing_skills: [] };
    const first = s.app.manager.start({ workflowId: "wf_job_application", input: { item, index: 0 } });
    for (let i = 0; i < 200 && s.app.runs.get(first.id)!.status !== "waiting"; i++) await new Promise((r) => setTimeout(r, 5));
    const second = s.app.manager.start({ workflowId: "wf_job_application", input: { item, index: 0 } });
    assert.equal((await s.app.manager.waitFor(second.id)).status, "succeeded");
    assert.equal(s.app.approvals.list("pending").length, 1);
  } finally {
    await s.close();
  }
});

test("a typo'd filter fails the search", async () => {
  const s = await setup(feed([posting("a", "Data Engineer")], { ignored_params: [{ param: "countrys" }] }));
  try {
    const { out } = await s.search();
    assert.equal(out.status, "failed");
    assert.match(out.error!, /freehire ignored these filters: countrys/);
  } finally {
    await s.close();
  }
});

test("only 20 postings are scored per run and the rest are logged", async () => {
  const s = await setup(feed(Array.from({ length: 25 }, (_, i) => posting(`p${i}`, "Data Analyst"))));
  try {
    const { id, out } = await s.search();
    assert.equal(out.status, "succeeded", out.error);
    assert.equal((out.output as JsonObject).scored, 20);
    assert.ok(s.app.runs.events(id).some((e) => e.type === "step.log" && e.data?.message === "5 more new postings were not scored (20 per run)"));
  } finally {
    await s.close();
  }
});

test("stale or fake postings and postings with no shared skills are dropped before scoring", async () => {
  const s = await setup(
    feed([
      posting("ok", "Data Engineer"),
      posting("old", "Data Engineer", { reality: { class: "stale", fake_freshness: false } }),
      posting("fake", "Data Engineer", { reality: { class: "fresh", fake_freshness: true } }),
      posting("java", "Data Engineer", { skills: ["java"] }),
    ]),
  );
  try {
    const { id, out } = await s.search();
    assert.equal((out.output as JsonObject).scored, 1);
    assert.ok(s.app.runs.events(id).some((e) => e.type === "step.log" && e.data?.message === "Dropped 3 postings: 2 stale or fake, 1 with no shared skills"));
  } finally {
    await s.close();
  }
});

test("when every scoring fails the run fails and nothing is recorded as seen", async () => {
  const s = await setup(feed([posting("a", "Data Engineer"), posting("b", "Data Engineer")]), model({ failScoring: true }));
  try {
    const first = await s.search();
    assert.equal(first.out.status, "failed");
    assert.match(first.out.error!, /Scoring failed for every posting: /);
    const again = await s.search();
    assert.equal(again.out.status, "failed");
    assert.match(again.out.error!, /Scoring failed for every posting/);
    assert.equal(s.app.runs.events(again.id).filter((e) => e.type === "step.completed" && e.nodeId === "new").map((e) => ((e.data?.output as JsonObject).counts as JsonObject).new)[0], 2);
  } finally {
    await s.close();
  }
});

test("addExamples adds missing ids only, and the search ships disabled", () => {
  const workflows = new WorkflowRepo(openDatabase(":memory:"));
  assert.deepEqual(addExamples(workflows, EXAMPLES, ["wf_job_search", "wf_job_score", "wf_job_application"]), ["wf_job_search", "wf_job_score", "wf_job_application"]);
  assert.deepEqual(addExamples(workflows, EXAMPLES, ["wf_job_search", "wf_nope"]), []);
  assert.equal(workflows.get("wf_job_search")!.enabled, false);
  assert.equal(workflows.get("wf_job_score")!.enabled, true);
});

test("an answer cut off at the HTTP size limit fails the search instead of finding nothing", async () => {
  const big = Array.from({ length: 40 }, (_, i) => posting(`b${i}`, "Data Engineer", { description: "x".repeat(6000) }));
  const s = await setup(feed(big));
  try {
    const { out } = await s.search();
    assert.equal(out.status, "failed");
    assert.match(out.error!, /freehire's answer was too large and got cut off/);
  } finally {
    await s.close();
  }
});

test("a cover letter that fails still produces the card, saying so", async () => {
  const s = await setup(feed([posting("a", "Data Engineer")]), model({ failLetter: true }));
  try {
    await s.search();
    for (let i = 0; i < 400 && !s.app.approvals.list("pending").length; i++) await new Promise((r) => setTimeout(r, 10));
    const cards = s.app.approvals.list("pending");
    assert.equal(cards.length, 1);
    assert.match(String((cards[0]!.details as JsonObject).cover_letter), /^Could not write a letter: /);
  } finally {
    await s.close();
  }
});

test("seniority reaches the score prompt and salary reaches the card", async () => {
  const enrichment = { seniority: "lead", salary_min: 1900000, salary_max: 3400000, salary_currency: "INR", salary_period: "year" };
  const s = await setup(feed([posting("a", "Data Engineer", { enrichment })]));
  try {
    await s.search();
    await s.settle();
    assert.ok(s.ai.calls.some((c) => c.prompt.includes("Score how well") && c.prompt.includes("Seniority: lead")));
    const card = s.app.approvals.list("pending")[0]!;
    assert.equal((card.details as JsonObject).salary, "1900000 to 3400000 INR per year");
  } finally {
    await s.close();
  }
});
