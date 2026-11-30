/**
 * Secrets, trigger state and hook secrets: storage, and that secret values never leak into what
 * StepBoard stores or returns.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db/database.ts";
import { SecretRepo, TriggerStateRepo, WorkflowRepo } from "../src/db/repositories.ts";
import { graph, step } from "./helpers.ts";

test("SecretRepo stores values but lists names only", () => {
  const repo = new SecretRepo(openDatabase(":memory:"));
  repo.set("github_token", "ghp_abc");
  const listed = repo.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.name, "github_token");
  assert.equal(typeof listed[0]!.updatedAt, "string");
  assert.equal("value" in listed[0]!, false);
  assert.deepEqual(repo.all(), { github_token: "ghp_abc" });
});

test("SecretRepo rejects names outside [a-z0-9_]{1,64}", () => {
  const repo = new SecretRepo(openDatabase(":memory:"));
  assert.throws(() => repo.set("Bad Name", "x"), /secret name/i);
  assert.throws(() => repo.set("a".repeat(65), "x"), /secret name/i);
});

test("SecretRepo deletes", () => {
  const repo = new SecretRepo(openDatabase(":memory:"));
  repo.set("github_token", "ghp_abc");
  assert.equal(repo.delete("github_token"), true);
  assert.equal(repo.delete("github_token"), false);
  assert.deepEqual(repo.all(), {});
});

test("TriggerStateRepo keeps one state per workflow and kind", () => {
  const repo = new TriggerStateRepo(openDatabase(":memory:"));
  repo.set("wf_1", "folder", { seen: { a: 1 } });
  repo.set("wf_1", "page", { hash: "x" });
  assert.deepEqual(repo.get("wf_1", "folder"), { seen: { a: 1 } });
  repo.delete("wf_1", "page");
  assert.equal(repo.get("wf_1", "page"), undefined);
  repo.delete("wf_1");
  assert.equal(repo.get("wf_1", "folder"), undefined);
});

test("hook secrets are stored on the workflow but never returned with it", () => {
  const repo = new WorkflowRepo(openDatabase(":memory:"));
  const wf = repo.create({ id: "wf_x", name: "X", graph: graph([step("start", "trigger")], []) });
  assert.equal(repo.hookSecret(wf.id), null);
  repo.setHookSecret(wf.id, "s3cret");
  assert.equal(repo.hookSecret(wf.id), "s3cret");
  assert.equal("hookSecret" in repo.get(wf.id)!, false);
  assert.equal(JSON.stringify(repo.list()).includes("s3cret"), false);
  repo.setHookSecret(wf.id, null);
  assert.equal(repo.hookSecret(wf.id), null);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { redact, unredact } from "../src/engine/redact.ts";
import { validateGraph } from "../src/engine/graph.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { edge } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "stepboard-secrets-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("redact replaces secret values of 4+ characters and unredact restores them", () => {
  const secrets = { gh: "ghp_abc1", pin: "123" };
  const out = redact({ a: "Bearer ghp_abc1", list: ["ghp_abc1", "123"], n: 4 }, secrets);
  assert.deepEqual(out, { a: "Bearer [secret:gh]", list: ["[secret:gh]", "123"], n: 4 });
  assert.deepEqual(unredact(out, secrets), { a: "Bearer ghp_abc1", list: ["ghp_abc1", "123"], n: 4 });
});

test("redact prefers the longest value when one secret contains another", () => {
  assert.equal(redact("key-abcd-long", { short: "abcd", long: "key-abcd-long" }), "[secret:long]");
});

test("validation reports a secret that does not exist", () => {
  const g = graph([step("start", "trigger"), step("t", "transform", { value: { k: "{{ secrets.missing }}" } })], [edge("start", "t")]);
  const issues = validateGraph(g, createRegistry(), new Set(["present"]));
  assert.ok(issues.some((i) => i.message === "Unknown secret 'missing'"));
  assert.ok(!validateGraph(g, createRegistry(), new Set(["missing"])).some((i) => i.message.includes("secret")));
});

/** trigger -> code step echoing a secret -> output. */
function echoGraph() {
  return graph(
    [step("start", "trigger"), step("echo", "code", { inputs: { t: "{{ secrets.tok }}" }, code: "return { echoed: inputs.t };", timeoutMs: 2000 }), step("result", "output", { value: { got: "{{ steps.echo.echoed }}" } })],
    [edge("start", "echo"), edge("echo", "result")],
  );
}

test("a secret used in a run never reaches the journal, cache or returned output", async () => {
  const dbPath = join(dir, "leak.db");
  const app = createApp({ dbPath, ai: new MockProvider(), cron: false });
  try {
    app.secrets.set("tok", "s3cr3t-value");
    app.workflows.create({ id: "wf_s", name: "S", graph: echoGraph() });
    const run = app.manager.start({ workflowId: "wf_s", input: {} });
    const outcome = await app.manager.waitFor(run.id);
    assert.equal(outcome.status, "succeeded");
    assert.deepEqual(outcome.output, { got: "[secret:tok]" });
    const stored = JSON.stringify({ run: app.runs.get(run.id), events: app.runs.events(run.id) });
    assert.ok(stored.includes("[secret:tok]"));
    assert.ok(!stored.includes("s3cr3t-value"));
    const cache = JSON.stringify(openDatabase(dbPath).prepare("SELECT result FROM step_cache").all());
    assert.ok(!cache.includes("s3cr3t-value"));
  } finally {
    await app.close();
  }
});

test("re-running from a step restores redacted values before downstream steps read them", async () => {
  const app = createApp({ dbPath: join(dir, "fork.db"), ai: new MockProvider(), cron: false });
  try {
    app.secrets.set("tok", "s3cr3t-value");
    app.workflows.create({ id: "wf_f", name: "F", graph: echoGraph() });
    // The output step compares against the real value, so a seeded placeholder would flip it.
    app.workflows.update("wf_f", { graph: { ...echoGraph(), nodes: echoGraph().nodes.map((n) => (n.id === "result" ? { ...n, config: { value: { real: "{{ steps.echo.echoed == secrets.tok }}" } } } : n)) } });
    const first = app.manager.start({ workflowId: "wf_f", input: {} });
    assert.deepEqual((await app.manager.waitFor(first.id)).output, { real: true });
    const forked = app.manager.fork(first.id, "result");
    assert.ok(forked.seededSteps.includes("echo"));
    assert.deepEqual((await app.manager.waitFor(forked.id)).output, { real: true });
  } finally {
    await app.close();
  }
});

import type { AddressInfo } from "node:net";

/** Boots an app on a random port and returns a JSON request helper bound to it. */
async function bootHttp(name: string) {
  const app = createApp({ dbPath: join(dir, name), ai: new MockProvider(), cron: false });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null };
  };
  return { app, call };
}

test("secrets API stores values but never returns them", async () => {
  const { app, call } = await bootHttp("api.db");
  try {
    const put = await call("PUT", "/api/secrets/api_key", { value: "very-secret-1" });
    assert.equal(put.status, 200);
    assert.equal(put.body.name, "api_key");
    const list = await call("GET", "/api/secrets");
    assert.deepEqual(list.body.map((s: { name: string }) => s.name), ["api_key"]);
    assert.ok(!put.text.includes("very-secret-1") && !list.text.includes("very-secret-1"));
    assert.equal((await call("PUT", "/api/secrets/api_key", { value: "" })).status, 400);
    assert.equal((await call("PUT", "/api/secrets/Bad-Name", { value: "x" })).status, 400);
    assert.equal((await call("DELETE", "/api/secrets/nope")).status, 404);
    assert.deepEqual((await call("DELETE", "/api/secrets/api_key")).body, { deleted: true });
  } finally {
    await app.close();
  }
});

test("workflow validation through the API knows which secrets exist", async () => {
  const { app, call } = await bootHttp("api-validate.db");
  try {
    const g = graph([step("start", "trigger"), step("t", "transform", { value: { k: "{{ secrets.tok }}" } })], [edge("start", "t")]);
    const before = await call("POST", "/api/workflows", { name: "V", graph: g });
    const id = before.body.id;
    assert.ok((await call("GET", `/api/workflows/${id}`)).body.issues.some((i: { message: string }) => i.message === "Unknown secret 'tok'"));
    await call("PUT", "/api/secrets/tok", { value: "abcd-1234" });
    assert.ok(!(await call("GET", `/api/workflows/${id}`)).body.issues.some((i: { message: string }) => i.message.includes("secret")));
  } finally {
    await app.close();
  }
});

test("a secret passed to a Map child run is not stored or listed in the child's input", async () => {
  const app = createApp({ dbPath: join(dir, "map.db"), ai: new MockProvider(), cron: false });
  try {
    app.secrets.set("tok", "s3cr3t-value");
    app.workflows.create({ id: "wf_child", name: "C", graph: graph([step("start", "trigger"), step("result", "output", { value: { ok: "{{ input.item.token == secrets.tok }}" } })], [edge("start", "result")]) });
    app.workflows.create({
      id: "wf_parent",
      name: "P",
      graph: graph([step("start", "trigger"), step("each", "map", { items: "{{ [ { token: secrets.tok } ] }}", workflowId: "wf_child", concurrency: 1, maxItems: 5 })], [edge("start", "each")]),
    });
    const published: string[] = [];
    app.manager.subscribe((m) => published.push(JSON.stringify(m)));
    const parent = app.manager.start({ workflowId: "wf_parent", input: {} });
    const outcome = await app.manager.waitFor(parent.id);
    assert.equal(outcome.status, "succeeded");
    const children = app.runs.listForWorkflow("wf_child", 10);
    assert.equal(children.length, 1);
    // The child still saw the real value: the comparison inside it was true.
    assert.deepEqual(app.runs.get(children[0]!.id)!.output, { ok: true });
    const stored = JSON.stringify({ child: app.runs.get(children[0]!.id), list: children });
    assert.ok(!stored.includes("s3cr3t-value"), "child input stored in plain text");
    assert.ok(!published.join("\n").includes("s3cr3t-value"), "child input broadcast in plain text");
  } finally {
    await app.close();
  }
});

test("a run that reads a secret that no longer exists fails with a clear error", async () => {
  const app = createApp({ dbPath: join(dir, "missing.db"), ai: new MockProvider(), cron: false });
  try {
    app.workflows.create({ id: "wf_m", name: "M", graph: echoGraph() });
    const run = app.manager.start({ workflowId: "wf_m", input: {} });
    const outcome = await app.manager.waitFor(run.id);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error ?? "", /Unknown secret 'tok'/);
  } finally {
    await app.close();
  }
});
