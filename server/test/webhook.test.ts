/**
 * Secret webhook URLs: callable from any web page (bookmarklets, extensions, iOS Shortcuts) because
 * the URL itself carries the credential, while the plain webhook keeps refusing foreign pages.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { edge, graph, step } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "stepboard-hook-"));
after(() => rmSync(dir, { recursive: true, force: true }));

async function boot(name: string) {
  const app = createApp({ dbPath: join(dir, name), ai: new MockProvider(), cron: false });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  app.workflows.create({ id: "wf_h", name: "H", graph: graph([step("start", "trigger", { kind: "webhook" }), step("result", "output", { value: "{{ input.body.text }}" })], [edge("start", "result")]) });
  after(() => app.close());
  return { app, base };
}

/** POST as a page on another site would: with a foreign Origin header. */
function postFrom(origin: string, url: string, body: unknown) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
}

test("a secret hook URL accepts posts from other sites and says so in CORS headers", async () => {
  const { base } = await boot("ok.db");
  const created = await fetch(`${base}/api/workflows/wf_h/hook-secret`, { method: "POST" });
  assert.equal(created.status, 200);
  const { url } = (await created.json()) as { url: string };
  assert.match(url, /^\/hooks\/wf_h\/[A-Za-z0-9_-]{43}$/);
  const res = await postFrom("https://example.com", `${base}${url}?wait=1`, { text: "hi" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const out = (await res.json()) as { runId: string; output: unknown };
  assert.ok(out.runId);
  assert.equal(out.output, "hi");
});

test("preflight on a secret hook URL is answered", async () => {
  const { base } = await boot("preflight.db");
  const res = await fetch(`${base}/hooks/wf_h/anything`, { method: "OPTIONS", headers: { origin: "https://example.com", "access-control-request-method": "POST" } });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.match(res.headers.get("access-control-allow-methods") ?? "", /POST/);
  assert.match(res.headers.get("access-control-allow-headers") ?? "", /content-type/i);
});

test("wrong, rotated and removed secrets are refused", async () => {
  const { base } = await boot("wrong.db");
  assert.equal((await postFrom("https://example.com", `${base}/hooks/wf_h/not-set-yet`, {})).status, 401);
  const first = ((await (await fetch(`${base}/api/workflows/wf_h/hook-secret`, { method: "POST" })).json()) as { url: string }).url;
  assert.equal((await postFrom("https://example.com", `${base}/hooks/wf_h/wrong`, {})).status, 401);
  const second = ((await (await fetch(`${base}/api/workflows/wf_h/hook-secret`, { method: "POST" })).json()) as { url: string }).url;
  assert.notEqual(first, second);
  assert.equal((await postFrom("https://example.com", base + first, {})).status, 401);
  assert.equal((await postFrom("https://example.com", base + second, {})).status, 200);
  assert.deepEqual(await (await fetch(`${base}/api/workflows/wf_h/hook-secret`, { method: "DELETE" })).json(), { removed: true });
  assert.equal((await postFrom("https://example.com", base + second, {})).status, 401);
});

test("the plain hook still refuses other sites, and reading the secret state never shows it", async () => {
  const { base } = await boot("plain.db");
  assert.equal((await postFrom("https://example.com", `${base}/hooks/wf_h`, {})).status, 403);
  await fetch(`${base}/api/workflows/wf_h/hook-secret`, { method: "POST" });
  const text = await (await fetch(`${base}/api/workflows/wf_h/hook-secret`)).text();
  assert.deepEqual(JSON.parse(text), { exists: true });
  assert.ok(!/[A-Za-z0-9_-]{32,}/.test(text));
});

test("trigger status reports the kind, last fire and errors for a workflow", async () => {
  const { app, base } = await boot("status.db");
  app.workflows.create({ id: "wf_sch", name: "S", graph: graph([step("start", "trigger", { kind: "schedule", cron: "*/5 * * * *" })], []) });
  app.triggers.sync();
  app.ticker.tick(new Date("2026-11-30T10:05:00Z"));
  const status = (await (await fetch(`${base}/api/workflows/wf_sch/trigger`)).json()) as { kind: string; lastFiredAt: string | null; lastError: string | null; detail: { nextRun?: string } };
  assert.equal(status.kind, "schedule");
  assert.equal(status.lastFiredAt, "2026-11-30T10:05:00.000Z");
  assert.equal(status.lastError, null);
  assert.equal(typeof status.detail.nextRun, "string");
  const manual = (await (await fetch(`${base}/api/workflows/wf_h/trigger`)).json()) as { kind: string };
  assert.equal(manual.kind, "webhook");
  assert.equal((await fetch(`${base}/api/workflows/nope/trigger`)).status, 404);
});
