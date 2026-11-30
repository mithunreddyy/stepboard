/**
 * The Files library: bytes on disk, text stored by version, edits, replace, rename, freezing
 * files for a run, and cleanup of versions nothing refers to any more.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDatabase } from "../src/db/database.ts";
import { ConflictError, NotFoundError, RunRepo, ValidationError, WorkflowRepo } from "../src/db/repositories.ts";
import { FileRepo, MAX_FILE_BYTES } from "../src/files/repo.ts";
import { makePdf } from "./pdf-fixtures.ts";

const root = mkdtempSync(join(tmpdir(), "stepboard-files-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

/** A repo over a fresh in-memory database and its own folder. */
function repo() {
  const dir = join(root, `d${n++}`);
  const db = openDatabase(":memory:");
  return { files: new FileRepo(db, dir), dir, db };
}

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("put stores bytes, text and version", () => {
  const { files, dir } = repo();
  const pdf = makePdf({ pages: [["Jane Doe"]] });
  const meta = files.put("resume", "Jane CV.pdf", pdf);
  assert.equal(meta.type, "pdf");
  assert.equal(meta.originalName, "Jane CV.pdf");
  assert.equal(meta.size, pdf.length);
  assert.equal(meta.version, sha("Jane Doe"));
  assert.equal(meta.edited, false);
  assert.deepEqual(files.text("resume"), { text: "Jane Doe", data: null });
  assert.deepEqual(Buffer.from(files.bytes("resume")!), Buffer.from(pdf));
  assert.equal(readdirSync(dir).length, 1);
  assert.deepEqual(files.list().map((f) => f.name), ["resume"]);
});

test("version is the text hash; edits make a new version and set edited", () => {
  const { files } = repo();
  files.put("notes", "notes.md", enc("# Old"));
  const edited = files.saveText("notes", "# New");
  assert.equal(edited.version, sha("# New"));
  assert.equal(edited.edited, true);
  assert.equal(files.text("notes")!.text, "# New");
  files.put("jobs", "jobs.csv", enc("a\n1\n"));
  assert.throws(() => files.saveText("jobs", "b"), (e) => e instanceof ValidationError && e.message === "Only PDF, text and Markdown files have editable text");
});

test("replace requires replace and re-extracts, dropping edits", () => {
  const { files } = repo();
  files.put("resume", "a.txt", enc("first"));
  files.saveText("resume", "edited");
  assert.throws(() => files.put("resume", "b.txt", enc("second")), (e) => e instanceof ConflictError && e.message === "A file named 'resume' already exists");
  const meta = files.put("resume", "b.txt", enc("second"), { replace: true });
  assert.equal(meta.edited, false);
  assert.equal(meta.originalName, "b.txt");
  assert.equal(files.text("resume")!.text, "second");
});

test("name and size rules", () => {
  const { files } = repo();
  assert.throws(() => files.put("my resume", "a.txt", enc("x")), (e) => e instanceof ValidationError && e.message === "File names are letters, digits or _ (up to 64)");
  assert.throws(() => files.put("big", "a.txt", new Uint8Array(MAX_FILE_BYTES + 1)), (e) => e instanceof ValidationError && e.message === "File is larger than 10 MB");
  assert.throws(() => files.put("doc", "a.docx", enc("x")), /Supported files: PDF, text, Markdown, CSV and JSON/);
  assert.equal(files.list().length, 0);
});

test("freeze keeps a version readable after replace and delete; gc removes it once the run is gone", () => {
  const { files, dir, db } = repo();
  const g = { nodes: [], edges: [] };
  new WorkflowRepo(db).create({ id: "wf", name: "W", graph: g });
  const runs = new RunRepo(db);
  for (const id of ["run_1", "run_2"]) runs.create({ id, workflowId: "wf", workflowVersion: 1, graph: g, trigger: "manual", input: {}, parentRunId: null, forkedFrom: null, useCache: true, model: null });
  files.put("resume", "a.txt", enc("v1"));
  files.put("jobs", "jobs.csv", enc("title\nEngineer\n"));
  const frozen = files.freeze("run_1", ["resume", "jobs", "missing"]);
  assert.deepEqual(Object.keys(frozen).sort(), ["jobs", "resume"]);
  assert.deepEqual(frozen.jobs!.data, [{ title: "Engineer" }]);
  files.put("resume", "b.txt", enc("v2"), { replace: true });
  files.delete("jobs");
  const again = files.frozen("run_1");
  assert.equal(again.resume!.text, "v1");
  assert.equal(again.resume!.version, sha("v1"));
  assert.deepEqual(again.jobs!.data, [{ title: "Engineer" }]);
  assert.equal(files.freeze("run_2", ["resume"]).resume!.text, "v2");
  // Only the current resume's bytes stay on disk.
  assert.equal(readdirSync(dir).length, 1);
  db.prepare("DELETE FROM runs WHERE id = 'run_1'").run();
  files.gc();
  const versions = (db.prepare("SELECT version FROM file_texts").all() as { version: string }[]).map((r) => r.version);
  assert.deepEqual(versions, [sha("v2")]);
});

test("rename and its conflicts", () => {
  const { files } = repo();
  files.put("cv", "a.txt", enc("x"));
  files.put("other", "b.txt", enc("y"));
  assert.throws(() => files.rename("cv", "other"), (e) => e instanceof ConflictError && e.message === "A file named 'other' already exists");
  assert.throws(() => files.rename("nope", "x"), NotFoundError);
  assert.throws(() => files.rename("cv", "bad name"), ValidationError);
  files.rename("cv", "resume");
  assert.equal(files.get("cv"), undefined);
  assert.equal(files.text("resume")!.text, "x");
  assert.equal(files.delete("resume"), true);
  assert.equal(files.delete("resume"), false);
  assert.equal(existsSync(join(root, "nothing")), false);
});

test("files of different types with the same text keep their own data", () => {
  const { files } = repo();
  files.put("plain", "jobs.txt", enc("a,b\n1,2\n"));
  files.put("table", "jobs.csv", enc("a,b\n1,2\n"));
  assert.equal(files.text("plain")!.data, null);
  assert.deepEqual(files.text("table")!.data, [{ a: "1", b: "2" }]);
  assert.equal(files.get("plain")!.version, files.get("table")!.version);
  files.put("obj", "obj.json", enc('{"a":1}'));
  files.put("note", "note.txt", enc("x"));
  files.saveText("note", '{"a":1}');
  assert.equal(files.text("note")!.data, null);
  assert.deepEqual(files.freeze("r", ["table"]).table!.data, [{ a: "1", b: "2" }]);
  files.delete("table");
  assert.equal(files.text("plain")!.data, null);
});
