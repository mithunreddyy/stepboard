/**
 * The built-in shape validator for AI JSON answers, and the AI Prompt step's re-ask loop.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSchema, validateShape } from "../src/ai/schema.ts";
import { MockProvider, OllamaProvider } from "../src/ai/provider.ts";
import { RunExecutor } from "../src/engine/executor.ts";
import { validateGraph } from "../src/engine/graph.ts";
import type { Json, JsonObject } from "../src/engine/types.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { edge, graph, step } from "./helpers.ts";

const N_SCHEMA = { type: "object", required: ["n"], properties: { n: { type: "number" } } };

/** A mock that gives the scripted answers in order (the last one repeats). */
function scripted(answers: string[]) {
  const ai = new MockProvider();
  let i = 0;
  ai.respondWith(() => true, () => answers[Math.min(i++, answers.length - 1)]!);
  return ai;
}

/** Runs one AI Prompt step with JSON output and the given schema. */
async function ask(ai: MockProvider, schema: Json) {
  const g = graph([step("t", "trigger"), step("ai", "llm", { prompt: "Count", json: true, schema, temperature: 0 }), step("out", "output", { value: "{{ steps.ai.data }}" })], [edge("t", "ai"), edge("ai", "out")]);
  return new RunExecutor({ runId: "r", graph: g, input: {}, registry: createRegistry(), ai, emit: () => {} }).execute();
}

test("type: each kind, lists of kinds, integer", () => {
  assert.deepEqual(validateShape("x", { type: "number" }), ["$: expected number, got string"]);
  assert.deepEqual(validateShape(3, { type: "number" }), []);
  assert.deepEqual(validateShape(null, { type: ["string", "null"] }), []);
  assert.deepEqual(validateShape(true, { type: ["string", "null"] }), ["$: expected string or null, got boolean"]);
  assert.deepEqual(validateShape(1.5, { type: "integer" }), ["$: expected integer, got number"]);
  assert.deepEqual(validateShape(2, { type: "integer" }), []);
  assert.deepEqual(validateShape([], { type: "object" }), ["$: expected object, got array"]);
  assert.deepEqual(validateShape({}, { type: "array" }), ["$: expected array, got object"]);
  assert.deepEqual(validateShape(false, { type: "boolean" }), []);
});

test("required and properties nest paths", () => {
  assert.deepEqual(validateShape({}, { type: "object", required: ["a"] }), ["$.a: expected a value, got nothing"]);
  assert.deepEqual(validateShape({ a: 1 }, { type: "object", required: ["a"] }), []);
  const schema = { type: "object", properties: { a: { type: "object", properties: { b: { type: "string" } } } } };
  assert.deepEqual(validateShape({ a: { b: 2 } }, schema), ["$.a.b: expected string, got number"]);
});

test("items paths", () => {
  assert.deepEqual(validateShape([1, 2, "x"], { type: "array", items: { type: "number" } }), ["$[2]: expected number, got string"]);
  const schema = { type: "object", properties: { list: { type: "array", items: { type: "object", properties: { name: { type: "string" } } } } } };
  assert.deepEqual(validateShape({ list: [{ name: 1 }] }, schema), ["$.list[0].name: expected string, got number"]);
});

test("additionalProperties false", () => {
  assert.deepEqual(validateShape({ a: 1, z: 2 }, { type: "object", properties: { a: {} }, additionalProperties: false }), ["$.z: expected no such field, got number"]);
  assert.deepEqual(validateShape({ a: 1, z: 2 }, { type: "object", properties: { a: {} } }), []);
});

test("enum", () => {
  assert.deepEqual(validateShape("c", { enum: ["a", "b"] }), ['$: expected one of "a", "b", got "c"']);
  assert.deepEqual(validateShape("a", { enum: ["a", "b"] }), []);
});

test("counts, lengths and bounds", () => {
  assert.deepEqual(validateShape([1], { minItems: 2 }), ["$: expected at least 2 items, got 1"]);
  assert.deepEqual(validateShape([1, 2, 3], { maxItems: 2 }), ["$: expected at most 2 items, got 3"]);
  assert.deepEqual(validateShape("ab", { minLength: 3 }), ["$: expected at least 3 characters, got 2"]);
  assert.deepEqual(validateShape("hello", { maxLength: 3 }), ["$: expected at most 3 characters, got 5"]);
  assert.deepEqual(validateShape(-1, { minimum: 0 }), ["$: expected at least 0, got -1"]);
  assert.deepEqual(validateShape(11, { maximum: 10 }), ["$: expected at most 10, got 11"]);
  assert.deepEqual(validateShape([1, 2], { minItems: 2, maxItems: 2 }), []);
});

test("every problem is listed in document order", () => {
  const schema = { type: "object", required: ["a", "b"], properties: { c: { type: "number" } } };
  assert.deepEqual(validateShape({ c: "x" }, schema), ["$.a: expected a value, got nothing", "$.b: expected a value, got nothing", "$.c: expected number, got string"]);
});

test("checkSchema finds malformed schemas and ignored keywords", () => {
  assert.deepEqual(checkSchema({ type: "text" }), { errors: ["$.type: unknown type 'text'"], ignored: [] });
  assert.deepEqual(checkSchema({ type: "object", format: "x" }), { errors: [], ignored: ["$: format"] });
  assert.deepEqual(checkSchema([]).errors, ["$: a schema must be an object"]);
  assert.deepEqual(checkSchema({ required: "a" }).errors, ["$.required: must be a list of field names"]);
  assert.deepEqual(checkSchema({ properties: { a: { type: 5 } } }).errors, ["$.properties.a.type: unknown type '5'"]);
  assert.deepEqual(checkSchema({ items: { minItems: -1 } }).errors, ["$.items.minItems: must be a whole number, 0 or more"]);
  assert.deepEqual(checkSchema({ enum: "a" }).errors, ["$.enum: must be a list"]);
  assert.deepEqual(checkSchema({ minimum: "0" }).errors, ["$.minimum: must be a number"]);
  assert.deepEqual(checkSchema({ type: "object", properties: { a: { type: "string", pattern: "x" } } }).ignored, ["$.properties.a: pattern"]);
});

test("re-asks with the problems, then succeeds", async () => {
  const ai = scripted(['{"n":"x"}', '{"n":1}']);
  const outcome = await ask(ai, N_SCHEMA);
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(outcome.output, { n: 1 });
  assert.equal(ai.calls.length, 2);
  assert.match(ai.calls[1]!.prompt, /\$\.n: expected number, got string/);
  assert.ok(ai.calls[1]!.prompt.startsWith("Count"));
});

test("fails with the problems after 2 re-asks", async () => {
  const ai = scripted(["{}"]);
  const outcome = await ask(ai, N_SCHEMA);
  assert.equal(outcome.status, "failed");
  assert.match(outcome.error!, /Answer did not match the schema after 3 tries:/);
  assert.match(outcome.error!, /\$\.n: expected a value, got nothing/);
  assert.equal(ai.calls.length, 3);
  // Each re-ask builds on the original prompt, not on the previous re-ask.
  assert.equal(ai.calls[2]!.prompt.split("did not fit the required shape").length, 2);
});

test("an answer that is not JSON counts as a mismatch", async () => {
  const ai = scripted(["hello", '{"n":1}']);
  const outcome = await ask(ai, N_SCHEMA);
  assert.equal(outcome.status, "succeeded");
  assert.match(ai.calls[1]!.prompt, /\$: expected JSON, got text/);
});

test("lists at most 5 problems", async () => {
  const required = ["a", "b", "c", "d", "e", "f", "g"];
  const outcome = await ask(scripted(["{}"]), { type: "object", required });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error!.match(/expected a value/g)!.length, 5);
  assert.match(outcome.error!, /\(and 2 more\)$/);
});

test("without a schema the answer is not checked", async () => {
  const ai = scripted(['{"anything":true}']);
  const outcome = await ask(ai, null);
  assert.equal(outcome.status, "succeeded");
  assert.equal(ai.calls.length, 1);
});

test("malformed schema is a validation issue", () => {
  const llm = (schema: Json) => graph([step("t", "trigger"), step("ai", "llm", { prompt: "x", json: true, schema })], [edge("t", "ai")]);
  const bad = validateGraph(llm({ type: "text" }), createRegistry());
  assert.ok(bad.some((i) => i.level === "error" && i.nodeId === "ai" && i.message === "Schema: $.type: unknown type 'text'"));
  const extra = validateGraph(llm({ type: "object", format: "x" }), createRegistry());
  assert.ok(extra.some((i) => i.level === "warning" && i.message === "Schema ignores: $: format"));
  // With JSON output off the schema is not used, so it is not checked.
  const off = validateGraph(graph([step("t", "trigger"), step("ai", "llm", { prompt: "x", json: false, schema: { type: "text" } })], [edge("t", "ai")]), createRegistry());
  assert.ok(!off.some((i) => i.message.startsWith("Schema")));
});

test("Ollama receives the schema as format", async () => {
  const bodies: JsonObject[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ message: { content: "{}" } }), { status: 200 });
  }) as typeof fetch;
  try {
    const ollama = new OllamaProvider("http://127.0.0.1:1", "m");
    await ollama.chat({ prompt: "x", json: true, schema: N_SCHEMA });
    await ollama.chat({ prompt: "x", json: true });
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(bodies[0]!.format, N_SCHEMA);
  assert.equal("format" in bodies[1]!, false);
});

test("Ollama falls back to schema-in-the-prompt when the model has no structured output", async () => {
  const bodies: JsonObject[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    bodies.push(body);
    if (body.format !== undefined && body.model === "qwen3.5:9b") return new Response(JSON.stringify({ error: "structured output is unavailable" }), { status: 501 });
    return new Response(JSON.stringify({ message: { content: '{"n":1}' } }), { status: 200 });
  }) as typeof fetch;
  try {
    const ollama = new OllamaProvider("http://127.0.0.1:1", "qwen3.5:9b");
    const first = await ollama.chat({ prompt: "Count", json: true, schema: N_SCHEMA });
    assert.equal(first.text, '{"n":1}');
    assert.equal(bodies.length, 2);
    assert.equal("format" in bodies[1]!, false);
    const userText = String(((bodies[1]!.messages as JsonObject[]).at(-1) as JsonObject).content);
    assert.ok(userText.includes(JSON.stringify(N_SCHEMA)), userText);
    // The model is remembered: the next call goes straight to the prompt-only form.
    await ollama.chat({ prompt: "Again", json: true, schema: N_SCHEMA });
    assert.equal(bodies.length, 3);
    assert.equal("format" in bodies[2]!, false);
    // Other models still get the schema as `format`.
    await ollama.chat({ prompt: "Other", json: true, schema: N_SCHEMA, model: "granite4.2:8b" });
    assert.deepEqual(bodies[3]!.format, N_SCHEMA);
  } finally {
    globalThis.fetch = real;
  }
});
