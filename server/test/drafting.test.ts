/**
 * Templates as models and people actually write them: Jinja-style pipes, curly quotes, extra
 * braces, and fields a step never outputs. Each either works or is caught on the board, with a
 * message the Composer can repair from.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { composeWorkflow } from "../src/ai/composer.ts";
import { MockProvider } from "../src/ai/provider.ts";
import { evaluate } from "../src/engine/expression.ts";
import { validateGraph } from "../src/engine/graph.ts";
import { analyseTemplates, fixBraces } from "../src/engine/template.ts";
import type { JsonObject } from "../src/engine/types.ts";
import { createRegistry } from "../src/steps/registry.ts";
import { edge, graph, step } from "./helpers.ts";

test("pipe filters work like function calls", () => {
  const scope = { items: ["a", "b"], name: "ada", none: null };
  assert.equal(evaluate("items | join(', ')", scope), "a, b");
  assert.equal(evaluate("items | length > 1", scope), true);
  assert.equal(evaluate("none | default('n/a')", scope), "n/a");
  assert.equal(evaluate("name | upper", scope), "ADA");
  assert.equal(evaluate("items | first", scope), "a");
  assert.equal(evaluate("items | last", scope), "b");
  assert.equal(evaluate("items | count", scope), 2);
  assert.equal(evaluate("items | tojson", scope), '["a","b"]');
  assert.equal(evaluate("false || name", scope), "ada");
  assert.throws(() => evaluate("items | nope", scope), /Unknown function 'nope'/);
});

test("curly quotes are quotes", () => {
  assert.equal(evaluate("“hi” + ‘!’", {}), "hi!");
  assert.equal(evaluate("join(items, “-”)", { items: [1, 2] }), "1-2");
});

test("extra braces are flagged", () => {
  assert.deepEqual(analyseTemplates({ v: "{{ a }}}" }).errors, ["Template has an extra '}' after '}}': {{ a }}}"]);
  assert.deepEqual(analyseTemplates({ v: "x {{{ a }}" }).errors, ["Template has an extra '{' before '{{': x {{{ a }}"]);
  assert.deepEqual(analyseTemplates({ v: "{{ a }} and {{ b }}" }).errors, []);
});

/** Trigger → fetch (http) → t (transform) → out, with `reads` in the transform. */
function reader(reads: string, tValue: unknown = "{{ steps.fetch.body }}") {
  return graph(
    [step("start", "trigger"), step("fetch", "http", { url: "https://example.com" }), step("t", "transform", { value: tValue as JsonObject }), step("out", "output", { value: reads })],
    [edge("start", "fetch"), edge("fetch", "t"), edge("t", "out")],
  );
}
const messages = (g: ReturnType<typeof reader>) => validateGraph(g, createRegistry()).filter((i) => i.level === "error").map((i) => i.message);

test("reading a field a step never outputs is an error naming the real ones", () => {
  assert.deepEqual(messages(reader("{{ steps.fetch.result }}")), ["Reads steps.fetch.result, but 'fetch' (HTTP Request) outputs status, ok, headers, body"]);
  assert.deepEqual(messages(reader("{{ steps.fetch.body.items }}")), []);
  assert.deepEqual(messages(reader("{{ steps.fetch['body'] }}")), []);
  assert.deepEqual(messages(reader("{{ steps.fetch.error.message ?? steps.fetch }}")), []);
  // A transform with an object literal outputs exactly its keys; a templated one is not checked.
  assert.deepEqual(messages(reader("{{ steps.t.value }}", { jobs: "{{ steps.fetch.body }}" })), ["Reads steps.t.value, but 't' (Transform) outputs jobs"]);
  assert.deepEqual(messages(reader("{{ steps.t.value }}")), []);
});

test("a Map step needs a workflow", () => {
  const g = graph([step("start", "trigger"), step("each", "map", { items: "{{ input.items }}", workflowId: "" })], [edge("start", "each")]);
  assert.ok(validateGraph(g, createRegistry()).some((i) => i.level === "error" && i.nodeId === "each" && i.message === "Map: choose a workflow to run per item"));
});

test("the Composer repairs extra braces in drafts", async () => {
  const ai = new MockProvider();
  ai.respondWith(
    () => true,
    () =>
      JSON.stringify({
        name: "Echo",
        nodes: [
          { id: "start", type: "trigger", name: "Start", config: { sampleInput: { x: 1 } } },
          { id: "result", type: "output", name: "Result", config: { value: { x: "{{ input.x }}}", y: "{{{ input.x }}" } } },
        ],
        edges: [{ source: "start", target: "result", handle: null }],
      }),
  );
  const out = await composeWorkflow("Echo the number back to me", ai, createRegistry());
  assert.deepEqual(out.graph.nodes.find((n) => n.id === "result")!.config.value, { x: "{{ input.x }}", y: "{{ input.x }}" });
  assert.equal(out.attempts.length, 1);
});

test("JSON-shaped text that ends in a template is valid and left alone", () => {
  for (const v of ['{"n": {{ input.n }}}', 'Reply as {"score": {{ steps.a.text }}}', '{"a": {"b": {{ x }}}}']) {
    assert.deepEqual(analyseTemplates({ v }).errors, [], v);
    assert.equal(fixBraces(v), v);
  }
  assert.equal(fixBraces("{{ a }}}"), "{{ a }}");
  assert.equal(fixBraces("{{{ a }}"), "{{ a }}");
  assert.equal(fixBraces('{"n": {{{ x }}}}'), '{"n": {{ x }}}');
});

test("an unknown trigger kind is an error naming the valid ones", () => {
  const g = graph([step("start", "trigger", { kind: "timer" })], []);
  assert.ok(validateGraph(g, createRegistry()).some((i) => i.level === "error" && i.message === "Trigger kind 'timer' is not one of manual, webhook, schedule, folder, page, failure"));
});

test("the Composer turns common trigger kind slips into the real kind", async () => {
  const ai = new MockProvider();
  ai.respondWith(
    () => true,
    () => JSON.stringify({ name: "Daily", nodes: [{ id: "start", type: "trigger", name: "Start", config: { kind: "cron", cron: "0 9 * * *", sampleInput: {} } }, { id: "result", type: "output", name: "Result", config: { value: "hi" } }], edges: [{ source: "start", target: "result", handle: null }] }),
  );
  const out = await composeWorkflow("Say hi every morning at nine", ai, createRegistry());
  const trigger = out.graph.nodes.find((n) => n.type === "trigger")!.config;
  assert.equal(trigger.kind, "schedule");
  assert.equal(trigger.cron, "0 9 * * *");
});

test("the Composer merges one Output step per branch into a single Output", async () => {
  const ai = new MockProvider();
  ai.respondWith(
    () => true,
    () =>
      JSON.stringify({
        name: "Branchy",
        nodes: [
          { id: "start", type: "trigger", name: "Start", config: { sampleInput: { n: 5 } } },
          { id: "check", type: "condition", name: "Big?", config: { test: "{{ input.n > 3 }}" } },
          { id: "big", type: "output", name: "Big", config: { value: "big" } },
          { id: "small", type: "output", name: "Small", config: { value: "small" } },
        ],
        edges: [
          { source: "start", target: "check", handle: null },
          { source: "check", target: "big", handle: "true" },
          { source: "check", target: "small", handle: "false" },
        ],
      }),
  );
  const out = await composeWorkflow("Say big when n is more than three", ai, createRegistry());
  assert.equal(out.attempts.length, 1, JSON.stringify(out.attempts));
  assert.equal(out.tested, true);
  const outputs = out.graph.nodes.filter((n) => n.type === "output");
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0]!.config.value, "{{ steps.big ?? steps.small }}");
  assert.deepEqual(out.graph.nodes.filter((n) => n.id === "big" || n.id === "small").map((n) => n.type), ["transform", "transform"]);
});

test("reading a data field an AI step's schema doesn't declare is an error", () => {
  const schema = { type: "object", properties: { summary: { type: "string" }, popular: { type: "boolean" } } };
  const g = (test: string, s: unknown = schema) =>
    graph([step("start", "trigger"), step("ai", "llm", { prompt: "x", json: true, schema: s as JsonObject }), step("check", "condition", { test })], [edge("start", "ai"), edge("ai", "check")]);
  const errs = (x: ReturnType<typeof g>) => validateGraph(x, createRegistry()).filter((i) => i.level === "error").map((i) => i.message);
  assert.deepEqual(errs(g("{{ steps.ai.data.stars > 50000 }}")), ["Reads steps.ai.data.stars, but the JSON schema of 'ai' (AI Prompt) has summary, popular"]);
  assert.deepEqual(errs(g("{{ steps.ai.data.popular }}")), []);
  assert.deepEqual(errs(g("{{ steps.ai.data.stars }}", null)), []);
});
