/**
 * The Files API: upload, list, read, download, replace rules, size and type errors, edited
 * text, rename (which updates the workflows that use the file), and the Origin check.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { MAX_FILE_BYTES } from "../src/files/repo.ts";
import { graph, step } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "stepboard-files-api-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

async function boot() {
  const app = createApp({ dbPath: join(dir, `a${n++}.db`), ai: new MockProvider(), cron: false });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const raw = body instanceof Uint8Array;
    const res = await fetch(base + path, { method, headers: raw ? headers : { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : raw ? (body as BodyInit) : JSON.stringify(body) });
    const type = res.headers.get("content-type") ?? "";
    return { status: res.status, headers: res.headers, body: type.includes("json") ? ((await res.json()) as any) : new Uint8Array(await res.arrayBuffer()) };
  };
  return { app, call };
}

const enc = (s: string) => new TextEncoder().encode(s);

test("upload, list with usedBy, read, download round-trips bytes", async () => {
  const { app, call } = await boot();
  try {
    const up = await call("PUT", "/api/files/jobs?filename=jobs.csv", enc("title,city\nEngineer,Pune\n"));
    assert.equal(up.status, 200);
    assert.equal(up.body.type, "csv");
    app.workflows.create({ id: "wf", name: "Job hunt", graph: { ...graph([step("start", "trigger")], []), files: ["jobs"] } });
    const list = await call("GET", "/api/files");
    assert.deepEqual(list.body.files.map((f: any) => [f.name, f.usedBy]), [["jobs", [{ id: "wf", name: "Job hunt" }]]]);
    const one = await call("GET", "/api/files/jobs");
    assert.equal(one.body.text, "title,city\nEngineer,Pune\n");
    assert.deepEqual(one.body.preview, [{ title: "Engineer", city: "Pune" }]);
    const dl = await call("GET", "/api/files/jobs/download");
    assert.equal(dl.headers.get("content-disposition"), 'attachment; filename="jobs.csv"');
    assert.equal(new TextDecoder().decode(dl.body as Uint8Array), "title,city\nEngineer,Pune\n");
  } finally {
    await app.close();
  }
});

test("an existing name needs replace=1", async () => {
  const { app, call } = await boot();
  try {
    await call("PUT", "/api/files/resume?filename=a.txt", enc("one"));
    const again = await call("PUT", "/api/files/resume?filename=b.txt", enc("two"));
    assert.equal(again.status, 409);
    assert.deepEqual(again.body, { error: "A file named 'resume' already exists" });
    assert.equal((await call("PUT", "/api/files/resume?filename=b.txt&replace=1", enc("two"))).status, 200);
    assert.equal((await call("GET", "/api/files/resume")).body.text, "two");
  } finally {
    await app.close();
  }
});

test("over 10 MB is 413, an unsupported or broken file is 422", async () => {
  const { app, call } = await boot();
  try {
    const big = await call("PUT", "/api/files/big?filename=a.txt", new Uint8Array(MAX_FILE_BYTES + 1));
    assert.equal(big.status, 413);
    assert.deepEqual(big.body, { error: "File is larger than 10 MB" });
    const docx = await call("PUT", "/api/files/cv?filename=cv.docx", enc("x"));
    assert.equal(docx.status, 422);
    assert.deepEqual(docx.body, { error: "Supported files: PDF, text, Markdown, CSV and JSON" });
    assert.equal((await call("PUT", "/api/files/cv?filename=cv.json", enc("{oops"))).status, 422);
    assert.equal((await call("GET", "/api/files")).body.files.length, 0);
  } finally {
    await app.close();
  }
});

test("rename updates the workflows that use the file and bumps their version", async () => {
  const { app, call } = await boot();
  try {
    await call("PUT", "/api/files/cv?filename=cv.txt", enc("x"));
    app.workflows.create({ id: "wf", name: "W", graph: { ...graph([step("start", "trigger"), step("read", "read_file", { file: "cv", describe: "" })], []), files: ["cv"] } });
    app.workflows.create({ id: "other", name: "O", graph: graph([step("start", "trigger")], []) });
    const res = await call("POST", "/api/files/cv/rename", { to: "resume" });
    assert.equal(res.status, 200);
    const wf = app.workflows.get("wf")!;
    assert.deepEqual(wf.graph.files, ["resume"]);
    assert.equal(wf.graph.nodes.find((n) => n.id === "read")!.config.file, "resume");
    assert.equal(wf.version, 2);
    assert.equal(app.workflows.get("other")!.version, 1);
    assert.equal((await call("POST", "/api/files/resume/rename", { to: "bad name" })).status, 400);
  } finally {
    await app.close();
  }
});

test("edited text saves and the version changes; delete removes the file", async () => {
  const { app, call } = await boot();
  try {
    const first = (await call("PUT", "/api/files/cv?filename=cv.md", enc("# Jane"))).body;
    const saved = await call("PUT", "/api/files/cv/text", { text: "# Jane Doe" });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.edited, true);
    assert.notEqual(saved.body.version, first.version);
    assert.equal((await call("DELETE", "/api/files/cv")).status, 200);
    assert.equal((await call("GET", "/api/files/cv")).status, 404);
  } finally {
    await app.close();
  }
});

test("uploads from another site's page are refused", async () => {
  const { app, call } = await boot();
  try {
    const res = await call("PUT", "/api/files/cv?filename=cv.txt", enc("x"), { origin: "https://evil.example" });
    assert.equal(res.status, 403);
    assert.equal(app.files.list().length, 0);
  } finally {
    await app.close();
  }
});
