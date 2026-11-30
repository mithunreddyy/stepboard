/**
 * Run reports: how a value's shape becomes blocks, the LaTeX, Markdown and CSV renderers, and the
 * report built from a run record and its journal.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunRecord } from "../src/db/repositories.ts";
import type { JsonObject, RunEvent } from "../src/engine/types.ts";
import { toCsv } from "../src/report/csv.ts";
import { escapeLatex, toLatex } from "../src/report/latex.ts";
import { toMarkdown } from "../src/report/markdown.ts";
import { blocksFor, buildReport, firstTable, type Report } from "../src/report/model.ts";
import { edge, graph, step } from "./helpers.ts";

test("a string becomes paragraphs split on blank lines", () => {
  assert.deepEqual(blocksFor("One line.\n\nSecond\nparagraph.", "Result"), [{ heading: "Result", blocks: [{ kind: "text", paragraphs: ["One line.", "Second\nparagraph."] }] }]);
});

test("null becomes an empty block and a scalar becomes text", () => {
  assert.deepEqual(blocksFor(null, "Result")[0]!.blocks, [{ kind: "empty", text: "No output" }]);
  assert.deepEqual(blocksFor(42, "Result")[0]!.blocks, [{ kind: "text", paragraphs: ["42"] }]);
});

test("an array of scalars becomes a list", () => {
  assert.deepEqual(blocksFor(["a", 2, true], "Result")[0]!.blocks, [{ kind: "list", items: ["a", "2", "true"] }]);
});

test("an array of flat objects becomes a table with columns in first-seen order, capped at 500 rows", () => {
  const rows = Array.from({ length: 501 }, (_, i): JsonObject => (i === 0 ? { name: "x", score: 1 } : { name: `n${i}`, score: i, note: "late" }));
  const [section] = blocksFor(rows, "Result");
  const table = section!.blocks[0]!;
  assert.equal(table.kind, "table");
  if (table.kind !== "table") return;
  assert.deepEqual(table.columns, ["name", "score", "note"]);
  assert.equal(table.rows.length, 500);
  assert.equal(table.total, 501);
  assert.deepEqual(table.rows[0], ["x", "1", ""]);
});

test("a flat object becomes fields, and an object holding one table shows both", () => {
  assert.deepEqual(blocksFor({ city: "Pune", temp: 31 }, "Result")[0]!.blocks, [{ kind: "fields", rows: [["city", "Pune"], ["temp", "31"]] }]);
  const sections = blocksFor({ summary: "Top movers", asOf: "2026-11-30", table: [{ symbol: "TCS", ret: 0.12 }] }, "Result");
  assert.deepEqual(sections[0]!.blocks, [{ kind: "fields", rows: [["summary", "Top movers"], ["asOf", "2026-11-30"]] }]);
  assert.equal(sections[1]!.heading, "table");
  assert.equal(sections[1]!.blocks[0]!.kind, "table");
});

test("deeply nested values fall back to formatted JSON", () => {
  const [section] = blocksFor({ a: { b: { c: [1, { d: 2 }] } } }, "Result");
  assert.equal(section!.blocks[0]!.kind, "code");
});

test("escapeLatex handles every special character, backslash first", () => {
  assert.equal(escapeLatex("50% of $5 & C:\\x_{1}~#^"), "50\\% of \\$5 \\& C:\\textbackslash{}x\\_\\{1\\}\\textasciitilde{}\\#\\textasciicircum{}");
  assert.equal(escapeLatex("a<b>c|d"), "a\\textless{}b\\textgreater{}c\\textbar{}d");
});

/** A report exercising every block kind. */
function sample(): Report {
  return {
    files: [],
    title: "Hello & goodbye",
    workflowId: "wf_x",
    runId: "run_1",
    status: "succeeded",
    finished: true,
    meta: [["Status", "succeeded"], ["Path", "C:\\temp\\"]],
    result: [
      { heading: "Result", blocks: [{ kind: "text", paragraphs: ["100% done_now"] }, { kind: "fields", rows: [["k#", "v$"]] }, { kind: "list", items: ["one", "two"] }] },
      { heading: "rows", blocks: [{ kind: "table", columns: ["name", "note"], rows: [["a, b", 'say "hi"\nnext']], total: 1 }] },
      { heading: "raw", blocks: [{ kind: "code", text: '{\n  "x": "}\\\\end{Verbatim}"\n}' }, { kind: "empty", text: "No output" }] },
    ],
    input: [{ heading: "Input", blocks: [{ kind: "empty", text: "No input" }] }],
    steps: [{ id: "a", name: "Step_A", type: "code", status: "done", durationMs: 12, reused: null, error: null }],
    errors: ["Bad thing at 50%"],
  };
}

test("the LaTeX document is complete and its environments balance", () => {
  const tex = toLatex(sample());
  assert.ok(tex.startsWith("\\documentclass"));
  assert.ok(tex.includes("\\begin{document}") && tex.trimEnd().endsWith("\\end{document}"));
  const begins = tex.match(/\\begin\{/g)?.length ?? 0;
  const ends = tex.match(/\\end\{/g)?.length ?? 0;
  assert.equal(begins, ends);
  assert.ok(tex.includes("Hello \\& goodbye"));
  assert.ok(tex.includes("100\\% done\\_now"));
  // A code line that spells \end{Verbatim} must not close the environment early.
  assert.equal(tex.match(/\\end\{Verbatim\}/g)?.length, 1);
});

test("Markdown has a title, a table and fenced code", () => {
  const md = toMarkdown(sample());
  assert.ok(md.startsWith("# Hello & goodbye"));
  assert.ok(md.includes("| name | note |"));
  assert.ok(md.includes("| a, b | say \"hi\" next |"));
  assert.ok(md.includes("```json"));
});

test("CSV quotes commas, quotes and newlines", () => {
  const table = firstTable(sample())!;
  assert.equal(toCsv(table), 'name,note\r\n"a, b","say ""hi""\nnext"\r\n');
});

/** A journal for trigger -> code -> condition with one skipped branch. */
function journal(): RunEvent[] {
  const e = (seq: number, ts: string, type: string, nodeId?: string, data?: Record<string, unknown>): RunEvent => ({ runId: "r", seq, ts, type, ...(nodeId ? { nodeId } : {}), ...(data ? { data } : {}) }) as RunEvent;
  return [
    e(1, "2026-11-30T10:00:00.000Z", "run.started"),
    e(2, "2026-11-30T10:00:00.000Z", "step.completed", "start", { output: {} }),
    e(3, "2026-11-30T10:00:00.010Z", "step.started", "calc"),
    e(4, "2026-11-30T10:00:00.250Z", "step.completed", "calc", { output: 5 }),
    e(5, "2026-11-30T10:00:00.260Z", "step.completed", "cached", { output: 1, cached: true }),
    e(6, "2026-11-30T10:00:00.270Z", "step.skipped", "nope"),
    e(7, "2026-11-30T10:00:00.300Z", "run.completed", undefined, { status: "succeeded" }),
  ];
}

/** A run record for the journal above. */
function run(status: RunRecord["status"], finishedAt: string | null): RunRecord {
  return {
    id: "run_abc",
    workflowId: "wf_x",
    workflowVersion: 3,
    graph: graph([step("start", "trigger"), step("calc", "code"), step("cached", "transform"), step("nope", "transform")], [edge("start", "calc")]),
    status,
    trigger: "manual",
    input: { name: "Ada" },
    output: "Well done",
    error: null,
    parentRunId: null,
    forkedFrom: null,
    useCache: true,
    model: null,
    startedAt: "2026-11-30T10:00:00.000Z",
    finishedAt,
  };
}

test("buildReport lists steps with durations, reuse and skips", () => {
  const r = buildReport(run("succeeded", "2026-11-30T10:00:00.300Z"), journal(), "Hello");
  assert.equal(r.title, "Hello");
  assert.equal(r.finished, true);
  const byId = Object.fromEntries(r.steps.map((s) => [s.id, s]));
  assert.equal(byId.calc!.durationMs, 240);
  assert.equal(byId.calc!.status, "done");
  assert.equal(byId.cached!.reused, "cache");
  assert.equal(byId.nope!.status, "skipped");
  assert.deepEqual(r.result[0]!.blocks, [{ kind: "text", paragraphs: ["Well done"] }]);
  assert.ok(r.meta.some(([k, v]) => k === "Duration" && v === "300 ms"));
});

test("buildReport on a run still waiting says it is not finished", () => {
  const r = buildReport(run("waiting", null), journal().slice(0, 4), "Hello");
  assert.equal(r.finished, false);
});

test("escapeLatex maps typographic characters and replaces ones pdflatex can't set", () => {
  assert.equal(escapeLatex("It’s ≥ 5 \u{1F680} & done"), "It's $\\geq$ 5 ? \\& done");
});

import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { findEngine } from "../src/report/pdf.ts";

const dir = mkdtempSync(join(tmpdir(), "stepboard-report-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Boots an app with one finished run of a workflow whose result is `value`. */
async function bootWithRun(name: string, value: unknown) {
  const app = createApp({ dbPath: join(dir, `${Math.random().toString(36).slice(2)}.db`), ai: new MockProvider(), cron: false, pdfEngine: null });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  after(() => app.close());
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  app.workflows.create({ id: "wf_r", name, graph: graph([step("start", "trigger"), step("result", "output", { value: value as never })], [edge("start", "result")]) });
  const run = app.manager.start({ workflowId: "wf_r", input: {} });
  await app.manager.waitFor(run.id);
  return { base, runId: run.id };
}

test("report routes serve each format with a type and a safe file name", async () => {
  const { base, runId } = await bootWithRun('Hello / "Test"', [{ name: "a", score: 1 }]);
  const model = await (await fetch(`${base}/api/runs/${runId}/report`)).json();
  assert.equal(model.title, 'Hello / "Test"');
  for (const [ext, type] of [["tex", "application/x-tex"], ["md", "text/markdown"], ["csv", "text/csv"], ["json", "application/json"]] as const) {
    const res = await fetch(`${base}/api/runs/${runId}/report.${ext}`);
    assert.equal(res.status, 200, ext);
    assert.equal(res.headers.get("content-type"), `${type}; charset=utf-8`);
    assert.equal(res.headers.get("content-disposition"), `attachment; filename="hello-test-${runId}.${ext}"`);
  }
  assert.equal(await (await fetch(`${base}/api/runs/${runId}/report.csv`)).text(), "name,score\r\n" + "a,1\r\n");
});

test("CSV is refused when the result has no table, and PDF says how to get one", async () => {
  const { base, runId } = await bootWithRun("Plain", "just text");
  const csv = await fetch(`${base}/api/runs/${runId}/report.csv`);
  assert.equal(csv.status, 404);
  assert.equal(((await csv.json()) as { error: string }).error, "This result has no table");
  const pdf = await fetch(`${base}/api/runs/${runId}/report.pdf`);
  assert.equal(pdf.status, 501);
  assert.match(((await pdf.json()) as { error: string }).error, /No TeX engine found/);
  assert.equal(((await (await fetch(`${base}/api/health`)).json()) as { pdf: boolean }).pdf, false);
  assert.equal((await fetch(`${base}/api/runs/nope/report`)).status, 404);
});

test("findEngine prefers tectonic, then latexmk, then pdflatex", () => {
  assert.equal(findEngine((c) => (c === "pdflatex" || c === "latexmk" ? `/bin/${c}` : null)), "/bin/latexmk");
  assert.equal(findEngine(() => null), null);
});

test("LaTeX never starts a cell or item with a line break, and never stacks two", () => {
  const r = sample();
  r.result = [{ heading: "Result", blocks: [{ kind: "fields", rows: [["answer", "\n\nThe summary\n\n\nnext line\n"]] }, { kind: "list", items: ["\nleading"] }] }];
  r.errors = ["\nboom"];
  const tex = toLatex(r);
  assert.ok(tex.includes("\\textbf{answer} & The summary\\newline next line \\\\"), tex);
  assert.ok(!/&\s*\\newline/.test(tex), "cell starts with a line break");
  assert.ok(!/\\item\{\}\s*\\newline/.test(tex), "item starts with a line break");
  assert.ok(!/\\newline\s*\\newline/.test(tex), "two line breaks in a row");
});

test("LaTeX rows and items that start with [ or * stay text", () => {
  const r = sample();
  r.steps = [{ id: "b", name: "[beta] Fetch page", type: "http", status: "done", durationMs: 5, reused: null, error: null }];
  r.result = [{ heading: "Result", blocks: [{ kind: "table", columns: ["c"], rows: [["*Important"], ["[1]"]], total: 2 }, { kind: "list", items: ["[x] done"] }] }];
  const tex = toLatex(r);
  assert.ok(tex.includes("{}[beta] Fetch page &"));
  assert.ok(tex.includes("{}*Important \\\\"));
  assert.ok(tex.includes("{}[1] \\\\"));
  assert.ok(tex.includes("\\item{} [x] done"));
});

test("CSV and JSON downloads keep every row; the page model stays capped", async () => {
  const rows = Array.from({ length: 600 }, (_, i) => ({ n: i }));
  const { base, runId } = await bootWithRun("Many", rows);
  const csv = await (await fetch(`${base}/api/runs/${runId}/report.csv`)).text();
  assert.equal(csv.trimEnd().split("\r\n").length, 601);
  const json = (await (await fetch(`${base}/api/runs/${runId}/report.json`)).json()) as { result: { blocks: { rows: unknown[] }[] }[]; output: unknown[] };
  assert.equal(json.result[0]!.blocks[0]!.rows.length, 600);
  assert.equal(json.output.length, 600);
  const model = (await (await fetch(`${base}/api/runs/${runId}/report`)).json()) as { result: { blocks: { rows: unknown[] }[] }[] };
  assert.equal(model.result[0]!.blocks[0]!.rows.length, 500);
});
