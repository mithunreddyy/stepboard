/**
 * StepScript and template tests.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { collectStepRefs, evaluate, ExpressionError } from "../src/engine/expression.ts";
import { renderTemplate, resolveDeep } from "../src/engine/template.ts";

const scope = { input: { name: "Ada", items: [1, 2, 3], nested: { "a-b": 5 } }, steps: { fetch: { body: { count: 7 } } } };

test("arithmetic, precedence and comparison", () => {
  assert.equal(evaluate("1 + 2 * 3", scope), 7);
  assert.equal(evaluate("(1 + 2) * 3", scope), 9);
  assert.equal(evaluate("steps.fetch.body.count >= 7 && !false", scope), true);
  assert.equal(evaluate("10 % 4 - -1", scope), 3);
});

test("member access, indexing and negative indexes", () => {
  assert.equal(evaluate("input.items[0]", scope), 1);
  assert.equal(evaluate("input.items[-1]", scope), 3);
  assert.equal(evaluate('input.nested["a-b"]', scope), 5);
  assert.equal(evaluate("input.missing.deeper", scope), null);
});

test("builtins and ternary", () => {
  assert.equal(evaluate("len(input.items)", scope), 3);
  assert.equal(evaluate("upper(input.name) + '!'", scope), "ADA!");
  assert.equal(evaluate("sum(input.items) > 5 ? 'big' : 'small'", scope), "big");
  assert.equal(evaluate("default(input.none, 'x')", scope), "x");
  assert.equal(evaluate("encode('M&M.NS')", scope), "M%26M.NS");
  assert.deepEqual(evaluate("{ n: len(input.items), first: input.items[0] }", scope), { n: 3, first: 1 });
});

test("structural equality", () => {
  assert.equal(evaluate("[1, 2] == [1, 2]", scope), true);
  assert.equal(evaluate("input.nope == null", scope), true);
});

test("prototype access and unknown functions are rejected", () => {
  assert.throws(() => evaluate("input.constructor", scope), ExpressionError);
  assert.throws(() => evaluate("input['__proto__']", scope), ExpressionError);
  assert.throws(() => evaluate("process()", scope), /Unknown function/);
});

test("syntax errors carry a position", () => {
  try {
    evaluate("1 +", scope);
    assert.fail("should throw");
  } catch (e) {
    assert.ok(e instanceof ExpressionError);
    assert.equal(e.pos, 3);
  }
});

test("collectStepRefs finds dotted and bracketed references", () => {
  assert.deepEqual(collectStepRefs("steps.a.x + steps['b'].y + len(steps.c)").sort(), ["a", "b", "c"]);
});

test("whole-string templates keep their type; mixed text interpolates", () => {
  assert.deepEqual(renderTemplate("{{ input.items }}", scope), [1, 2, 3]);
  assert.equal(renderTemplate("Hi {{ input.name }}, {{ len(input.items) }} items", scope), "Hi Ada, 3 items");
  assert.equal(renderTemplate("{{ a }} and {{ b }}", { a: 1, b: 2 }), "1 and 2");
  assert.deepEqual(resolveDeep({ a: "{{ input.name }}", code: "{{ raw }}", list: ["{{ 1 + 1 }}"] }, scope, ["code"]), { a: "Ada", code: "{{ raw }}", list: [2] });
});

test("extractJson repairs a missing brace between array items and truncated output", async () => {
  const { extractJson } = await import("../src/ai/provider.ts");
  const missing = 'Sure: {"nodes":[{"id":"a","config":{"x":1},{"id":"b","config":{}}],"edges":[]}';
  assert.deepEqual(extractJson(missing), { nodes: [{ id: "a", config: { x: 1 } }, { id: "b", config: {} }], edges: [] });
  assert.deepEqual(extractJson('{"a":[1,2,{"b":"}{"'), { a: [1, 2, { b: "}{" }] });
  assert.deepEqual(extractJson('```json\n{"a":1,}\n```'), { a: 1 });
});
