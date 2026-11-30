/**
 * Trigger sources with an injected clock and a recording `start`: schedules and catch-up, folder
 * watching, page-change checks, and the hub that routes workflows to sources.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db/database.ts";
import { TriggerStateRepo } from "../src/db/repositories.ts";
import type { Json, JsonObject, Workflow } from "../src/engine/types.ts";
import { TriggerHub, type TriggerContext } from "../src/triggers/hub.ts";
import { ScheduleTrigger } from "../src/triggers/schedule.ts";
import { graph, step } from "./helpers.ts";

/** A workflow whose trigger has the given config. */
export function wf(id: string, trigger: JsonObject, enabled = true): Workflow {
  return { id, name: id, description: "", graph: graph([step("start", "trigger", trigger)], []), version: 1, enabled, createdAt: "", updatedAt: "" };
}

/** A context whose clock the test moves, recording every run start. */
export function context(state = new TriggerStateRepo(openDatabase(":memory:")), at = "2026-11-30T10:00:00Z") {
  const started: { workflowId: string; input: Json; trigger: string }[] = [];
  let clock = new Date(at);
  const ctx: TriggerContext = {
    state,
    start: (workflowId, input, trigger) => void started.push({ workflowId, input, trigger }),
    now: () => clock,
    fetch: globalThis.fetch,
  };
  return { ctx, started, state, setNow: (iso: string) => (clock = new Date(iso)) };
}

test("schedule fires once per matching minute, with the sample input and scheduledAt", () => {
  const { ctx, started } = context();
  const s = new ScheduleTrigger(ctx);
  s.sync([wf("wf_a", { kind: "schedule", cron: "*/5 * * * *", sampleInput: { city: "Pune" } })]);
  s.tick(new Date("2026-11-30T10:05:00Z"));
  s.tick(new Date("2026-11-30T10:05:30Z"));
  s.tick(new Date("2026-11-30T10:07:00Z"));
  assert.equal(started.length, 1);
  assert.deepEqual(started[0], { workflowId: "wf_a", input: { city: "Pune", scheduledAt: "2026-11-30T10:05:00.000Z" }, trigger: "schedule" });
});

test("catch-up fires one run for the latest missed time, only once", () => {
  const { ctx, started, state } = context(undefined, "2026-11-30T13:20:00Z");
  state.set("wf_c", "schedule", { lastFiredAt: "2026-11-30T10:00:00.000Z" });
  const s = new ScheduleTrigger(ctx);
  const w = wf("wf_c", { kind: "schedule", cron: "0 * * * *", catchUp: true });
  s.sync([w]);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0]!.input, { scheduledAt: "2026-11-30T13:00:00.000Z", missed: true });
  s.sync([w]);
  assert.equal(started.length, 1);
  // The catch-up run counts as this hour's run, so a tick later in the hour does not repeat it.
  s.tick(new Date("2026-11-30T13:00:00Z"));
  assert.equal(started.length, 1);
});

test("catch-up is off unless the trigger asks for it", () => {
  const { ctx, started, state } = context(undefined, "2026-11-30T13:20:00Z");
  state.set("wf_c", "schedule", { lastFiredAt: "2026-11-30T10:00:00.000Z" });
  new ScheduleTrigger(ctx).sync([wf("wf_c", { kind: "schedule", cron: "0 * * * *" })]);
  assert.equal(started.length, 0);
});

test("catch-up survives a restart while the schedule had never fired", () => {
  const { ctx, started, state, setNow } = context(undefined, "2026-11-30T09:50:00Z");
  const w = wf("wf_n", { kind: "schedule", cron: "0 * * * *", catchUp: true });
  new ScheduleTrigger(ctx).sync([w]);
  setNow("2026-11-30T11:30:00Z");
  new ScheduleTrigger({ ...ctx, state }).sync([w]);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0]!.input, { scheduledAt: "2026-11-30T11:00:00.000Z", missed: true });
});

test("the hub skips disabled workflows and reports status by trigger kind", () => {
  const { ctx, started } = context();
  const schedule = new ScheduleTrigger(ctx);
  const list = [wf("wf_on", { kind: "schedule", cron: "* * * * *" }), wf("wf_off", { kind: "schedule", cron: "* * * * *" }, false), wf("wf_hand", { kind: "manual" })];
  const hub = new TriggerHub(ctx, [schedule], () => list);
  hub.sync();
  schedule.tick(new Date("2026-11-30T10:01:00Z"));
  assert.deepEqual(started.map((s) => s.workflowId), ["wf_on"]);
  assert.equal(hub.status("wf_on").kind, "schedule");
  assert.equal(hub.status("wf_on").lastFiredAt, "2026-11-30T10:01:00.000Z");
  assert.deepEqual(hub.status("wf_hand"), { kind: "manual", lastCheckedAt: null, lastFiredAt: null, lastError: null, detail: {} });
});

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { FolderTrigger } from "../src/triggers/folder.ts";

const tmp = mkdtempSync(join(tmpdir(), "stepboard-folder-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** A fresh empty folder under the test's temp dir. */
function folder(name: string): string {
  const p = join(tmp, name);
  mkdirSync(p, { recursive: true });
  return p;
}

test("folder: files present at first sync are a baseline, new ones fire once", async () => {
  const dirA = folder("a");
  writeFileSync(join(dirA, "old.txt"), "x");
  const { ctx, started } = context();
  const f = new FolderTrigger(ctx);
  f.sync([wf("wf_f", { kind: "folder", path: dirA, pattern: "*" })]);
  await f.poll();
  await f.poll();
  assert.equal(started.length, 0);
  writeFileSync(join(dirA, "new.jpg"), "img");
  await f.poll();
  await f.poll();
  await f.poll();
  assert.equal(started.length, 1);
  const input = started[0]!.input as { path: string; name: string; size: number; modifiedAt: string };
  assert.equal(input.name, "new.jpg");
  assert.equal(input.path, join(dirA, "new.jpg"));
  assert.equal(input.size, 3);
  assert.equal(started[0]!.trigger, "folder");
});

test("folder: the pattern filters by file name", async () => {
  const dirB = folder("b");
  const { ctx, started } = context();
  const f = new FolderTrigger(ctx);
  f.sync([wf("wf_p", { kind: "folder", path: dirB, pattern: "*.jpg" })]);
  await f.poll();
  writeFileSync(join(dirB, "note.txt"), "x");
  writeFileSync(join(dirB, "photo.JPG"), "x");
  await f.poll();
  await f.poll();
  assert.deepEqual(started.map((s) => (s.input as { name: string }).name), ["photo.JPG"]);
});

test("folder: a file still being written waits until its size stops changing", async () => {
  const dirC = folder("c");
  const { ctx, started } = context();
  const f = new FolderTrigger(ctx);
  f.sync([wf("wf_g", { kind: "folder", path: dirC })]);
  await f.poll();
  writeFileSync(join(dirC, "big.bin"), "0123456789");
  await f.poll();
  appendFileSync(join(dirC, "big.bin"), "0123456789");
  await f.poll();
  assert.equal(started.length, 0);
  await f.poll();
  assert.equal(started.length, 1);
  assert.equal((started[0]!.input as { size: number }).size, 20);
});

test("folder: a modified file fires again, a restart does not refire", async () => {
  const dirD = folder("d");
  const { ctx, started, state } = context();
  const w = wf("wf_m", { kind: "folder", path: dirD });
  const f = new FolderTrigger(ctx);
  f.sync([w]);
  await f.poll();
  writeFileSync(join(dirD, "doc.txt"), "v1");
  await f.poll();
  await f.poll();
  assert.equal(started.length, 1);
  utimesSync(join(dirD, "doc.txt"), new Date(), new Date(Date.now() + 5000));
  await f.poll();
  await f.poll();
  assert.equal(started.length, 2);
  const again = new FolderTrigger({ ...ctx, state });
  again.sync([w]);
  await again.poll();
  await again.poll();
  assert.equal(started.length, 2);
});

test("folder: changing the path baselines the new folder instead of firing", async () => {
  const one = folder("one");
  const two = folder("two");
  writeFileSync(join(two, "already.txt"), "x");
  const { ctx, started } = context();
  const f = new FolderTrigger(ctx);
  f.sync([wf("wf_c", { kind: "folder", path: one })]);
  await f.poll();
  f.sync([wf("wf_c", { kind: "folder", path: two })]);
  await f.poll();
  await f.poll();
  assert.equal(started.length, 0);
});

test("folder: a missing folder reports an error and starts nothing", async () => {
  const { ctx, started } = context();
  const f = new FolderTrigger(ctx);
  const missing = join(tmp, "nope");
  f.sync([wf("wf_x", { kind: "folder", path: missing })]);
  await f.poll();
  assert.equal(started.length, 0);
  assert.equal(f.status("wf_x")!.lastError, `Folder not found: ${missing}`);
});

test("folder: a workflow switched away from folder stops being watched", async () => {
  const dirE = folder("e");
  const { ctx, started } = context();
  const f = new FolderTrigger(ctx);
  f.sync([wf("wf_s", { kind: "folder", path: dirE })]);
  await f.poll();
  f.sync([]);
  writeFileSync(join(dirE, "late.txt"), "x");
  await f.poll();
  await f.poll();
  assert.equal(started.length, 0);
});

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { htmlToText, lineDiff } from "../src/triggers/diff.ts";
import { PageTrigger } from "../src/triggers/page.ts";

test("lineDiff lists lines added and removed", () => {
  assert.deepEqual(lineDiff("a\nb\nc", "a\nc\nd"), { added: ["d"], removed: ["b"] });
  assert.deepEqual(lineDiff("x\nx", "x"), { added: [], removed: ["x"] });
});

test("htmlToText keeps visible text only", () => {
  assert.equal(htmlToText("<p>Hi&nbsp;there</p><script>x()</script><style>p{}</style>"), "Hi there");
  assert.equal(htmlToText("<li>One &amp; two</li>\n<li>  three  </li>"), "One & two\nthree");
});

/** A local page whose status and body the test sets. */
async function page() {
  const res = { status: 200, body: "" };
  const server = createServer((_req, out) => {
    out.writeHead(res.status, { "content-type": "text/html" });
    out.end(res.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => server.close());
  return { res, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
}

test("page: the first check is a baseline, a change fires with the diff", async () => {
  const { res, url } = await page();
  res.body = "<ul><li>Alpha</li><li>Beta</li></ul>";
  const { ctx, started } = context();
  const p = new PageTrigger(ctx);
  p.sync([wf("wf_pg", { kind: "page", url, everyMinutes: 30, textOnly: true })]);
  await p.check("wf_pg");
  assert.equal(started.length, 0);
  await p.check("wf_pg");
  assert.equal(started.length, 0);
  res.body = "<ul><li>Alpha</li><li>Gamma</li></ul>";
  await p.check("wf_pg");
  assert.equal(started.length, 1);
  const input = started[0]!.input as { url: string; previous: string; current: string; added: string[]; removed: string[] };
  assert.equal(input.url, url);
  assert.equal(input.previous, "Alpha\nBeta");
  assert.equal(input.current, "Alpha\nGamma");
  assert.deepEqual(input.added, ["Gamma"]);
  assert.deepEqual(input.removed, ["Beta"]);
  p.stop();
});

test("page: an error keeps the baseline and is reported, recovery to the same page fires nothing", async () => {
  const { res, url } = await page();
  res.body = "<p>Stable</p>";
  const { ctx, started } = context();
  const p = new PageTrigger(ctx);
  p.sync([wf("wf_e", { kind: "page", url })]);
  await p.check("wf_e");
  res.status = 500;
  res.body = "<p>Oops</p>";
  await p.check("wf_e");
  assert.equal(started.length, 0);
  assert.equal(p.status("wf_e")!.lastError, "HTTP 500");
  res.status = 200;
  res.body = "<p>Stable</p>";
  await p.check("wf_e");
  assert.equal(started.length, 0);
  assert.equal(p.status("wf_e")!.lastError, null);
  p.stop();
});

test("page: checks are never more often than every 5 minutes", () => {
  const { ctx } = context();
  const p = new PageTrigger(ctx);
  assert.equal(p.intervalFor(wf("a", { kind: "page", url: "http://x", everyMinutes: 1 })), 5 * 60_000);
  assert.equal(p.intervalFor(wf("b", { kind: "page", url: "http://x", everyMinutes: 45 })), 45 * 60_000);
  assert.equal(p.intervalFor(wf("c", { kind: "page", url: "http://x" })), 30 * 60_000);
});

test("folder: switching away during a poll does not resurrect the old state", async () => {
  const dirR = folder("race");
  const { ctx, started, state } = context();
  const f = new FolderTrigger(ctx);
  const w = wf("wf_r", { kind: "folder", path: dirR });
  f.sync([w]);
  await f.poll();
  const inFlight = f.poll();
  f.sync([]);
  await inFlight;
  assert.equal(state.get("wf_r", "folder"), undefined);
  // Files that arrived while it was off must not flood in when it is switched back.
  writeFileSync(join(dirR, "while-off.txt"), "x");
  f.sync([w]);
  await f.poll();
  await f.poll();
  await f.poll();
  assert.equal(started.length, 0);
});

test("page: switching away during a check does not resurrect the old baseline", async () => {
  const { res, url } = await page();
  res.body = "<p>v1</p>";
  const { ctx, state } = context();
  const p = new PageTrigger(ctx);
  const w = wf("wf_pr", { kind: "page", url });
  p.sync([w]);
  await p.check("wf_pr");
  const inFlight = p.check("wf_pr");
  p.sync([]);
  await inFlight;
  assert.equal(state.get("wf_pr", "page"), undefined);
  p.stop();
});
