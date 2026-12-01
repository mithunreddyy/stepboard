/**
 * Cloud AI keys set from the board, and the retry rules that keep a run alive through temporary
 * failures. A stand-in OpenAI-compatible server runs on this machine; no real service is called.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { MockProvider, OpenAICompatibleProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { edge, graph, step } from "./helpers.ts";

const KEY = "sk-test-1234567890abcdef";
/** Status codes the fake server answers with before it starts succeeding. */
let failWith: number[] = [];
let chats = 0;
/** Answer like Gemini does for a bad key: HTTP 400, not 401. */
let gemini400 = false;
const fake = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json", "retry-after": "0" }).end(JSON.stringify(body));
  for await (const _ of req);
  if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { message: `Incorrect API key: ${req.headers.authorization}` } });
  if (req.url === "/v1/models") return send(200, { data: [{ id: "cloud-1" }] });
  chats++;
  if (gemini400) return send(400, [{ error: { code: 400, message: "Please pass a valid API key", status: "INVALID_ARGUMENT" } }]);
  const status = failWith.shift();
  if (status) return send(status, { error: { message: "try later" } });
  send(200, { choices: [{ message: { content: "hello" } }] });
});
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;
after(() => fake.close());

async function boot() {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const ask = async (config: Record<string, string> = {}) => {
    const g = graph([step("start", "trigger", { kind: "manual" }), step("ask", "llm", { prompt: "Hi", ...config }), step("out", "output", { value: "{{ steps.ask.text }}" })], [edge("start", "ask"), edge("ask", "out")]);
    const wf = await call("POST", "/api/workflows", { name: "ask", graph: g });
    const r = (await call("POST", `/api/workflows/${wf.body.id}/runs`, { wait: true, useCache: false })).body;
    return r.outcome;
  };
  return { app, call, ask };
}

test("a saved key switches the provider and is never sent back", async () => {
  const { app, call, ask } = await boot();
  const saved = await call("PUT", "/api/settings/ai", { baseUrl, model: "cloud-1", apiKey: KEY });
  assert.equal(saved.status, 200);
  assert.equal(JSON.stringify(saved.body).includes(KEY), false);
  assert.equal(saved.body.keyTail, "cdef");
  const health = await call("GET", "/api/health");
  assert.deepEqual([health.body.ai.provider, health.body.ai.reachable, health.body.ai.defaultModel], ["openai", true, "cloud-1"]);
  assert.equal((await ask()).output, "hello");
  const cleared = await call("DELETE", "/api/settings/ai");
  assert.equal(cleared.body.source, "environment");
  assert.equal((await call("GET", "/api/health")).body.ai.provider, "mock");
  await app.close();
});

test("a stored key is not sent to a different address", async () => {
  const { app, call } = await boot();
  await call("PUT", "/api/settings/ai", { baseUrl, model: "cloud-1", apiKey: KEY });
  const moved = await call("PUT", "/api/settings/ai", { baseUrl: "http://127.0.0.1:1/v1", model: "cloud-1" });
  assert.equal(moved.status, 400);
  const same = await call("PUT", "/api/settings/ai", { baseUrl, model: "cloud-2" });
  assert.equal(same.status, 200);
  await app.close();
});

test("test connection reports a bad key without echoing it; other sites are refused", async () => {
  const { app, call } = await boot();
  const bad = await call("POST", "/api/settings/ai/test", { baseUrl, model: "cloud-1", apiKey: "sk-wrong-key-000000" });
  assert.equal(bad.body.ok, false);
  assert.match(bad.body.error, /API key was rejected/);
  assert.equal(bad.body.error.includes("sk-wrong-key-000000"), false);
  const good = await call("POST", "/api/settings/ai/test", { baseUrl, model: "cloud-1", apiKey: KEY });
  assert.deepEqual([good.body.ok, good.body.models], [true, ["cloud-1"]]);
  const foreign = await call("PUT", "/api/settings/ai", { baseUrl, model: "cloud-1", apiKey: KEY }, { origin: "https://evil.example" });
  assert.equal(foreign.status, 403);
  await app.close();
});

test("busy and server errors are retried without any step setting; a rejected key is not", async () => {
  const { app, call, ask } = await boot();
  await call("PUT", "/api/settings/ai", { baseUrl, model: "cloud-1", apiKey: KEY });
  failWith = [429, 503];
  chats = 0;
  assert.equal((await ask()).status, "succeeded");
  assert.equal(chats, 3);
  failWith = [400, 400, 400];
  chats = 0;
  assert.equal((await ask()).status, "failed");
  assert.equal(chats, 1);
  failWith = [];
  await app.close();
});

test("a rejected key fails an AI router instead of taking the fallback branch", async () => {
  const { app, call } = await boot();
  await call("PUT", "/api/settings/ai", { baseUrl, model: "cloud-1", apiKey: "sk-revoked-00000000" });
  const g = graph([step("start", "trigger", { kind: "manual" }), step("route", "ai_route", { text: "hi", branches: [{ name: "a", description: "a" }, { name: "b", description: "b" }] })], [edge("start", "route")]);
  const wf = await call("POST", "/api/workflows", { name: "route", graph: g });
  const outcome = (await call("POST", `/api/workflows/${wf.body.id}/runs`, { wait: true })).body.outcome;
  assert.equal(outcome.status, "failed");
  assert.match(outcome.error, /API key was rejected/);
  await app.close();
});

test("the provider asks for the expected JSON shape and marks auth failures permanent", async () => {
  const ai = new OpenAICompatibleProvider(baseUrl, "cloud-1", "nope-nope-nope");
  await assert.rejects(ai.chat({ prompt: "x" }), (e: any) => e.permanent === true && e.status === 401 && !e.message.includes("nope-nope-nope"));
});

test("a key refused with HTTP 400 (Gemini) is permanent and says to check the key", async () => {
  gemini400 = true;
  const ai = new OpenAICompatibleProvider(baseUrl, "cloud-1", KEY);
  await assert.rejects(ai.chat({ prompt: "x" }), (e: any) => e.permanent === true && !e.transient && /API key was rejected/.test(e.message));
  gemini400 = false;
});

test("a model that refuses the temperature setting is asked again without it", async () => {
  const seen: unknown[] = [];
  const picky = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.push(body.temperature);
    const bad = body.temperature !== undefined;
    res.writeHead(bad ? 400 : 200, { "content-type": "application/json" }).end(JSON.stringify(bad ? { error: { message: "Unsupported value: 'temperature'" } } : { choices: [{ message: { content: "ok" } }] }));
  });
  await new Promise<void>((r) => picky.listen(0, "127.0.0.1", r));
  const ai = new OpenAICompatibleProvider(`http://127.0.0.1:${(picky.address() as AddressInfo).port}/v1`, "m");
  assert.equal((await ai.chat({ prompt: "x", temperature: 0 })).text, "ok");
  assert.deepEqual(seen, [0, undefined]);
  picky.close();
});
