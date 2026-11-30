/**
 * `{{ expression }}` templates on top of StepScript.
 *
 * Rule that keeps data typed: a string that is *exactly one* template (`"{{ steps.a.items }}"`)
 * evaluates to the raw value (array, number, object...). Mixed text interpolates each template
 * as text. Configs are resolved recursively, so any string anywhere in a step config may pull data.
 */
import { collectStepRefs, evaluate, parseExpression, toText } from "./expression.ts";
import type { Json, JsonObject } from "./types.ts";

/** Matches one `{{ ... }}` segment (non-greedy, may span lines). */
const TEMPLATE_RE = /\{\{([\s\S]+?)\}\}/g;

/** Matches a string consisting of a single template and nothing else. */
const WHOLE_RE = /^\s*\{\{([\s\S]+?)\}\}\s*$/;

/** Evaluates a template string against a scope. See module docs for the typing rule. */
export function renderTemplate(text: string, scope: Record<string, unknown>): Json {
  const whole = WHOLE_RE.exec(text);
  if (whole && !whole[1]!.includes("}}")) return evaluate(whole[1]!.trim(), scope);
  if (!text.includes("{{")) return text;
  return text.replace(TEMPLATE_RE, (_m, expr: string) => toText(evaluate(expr.trim(), scope)));
}

/**
 * Resolves every template in a JSON value. Keys listed in `rawKeys` (top level only) are
 * copied verbatim (a Code step's source must not be templated).
 */
export function resolveDeep(value: Json, scope: Record<string, unknown>, rawKeys: readonly string[] = []): Json {
  if (typeof value === "string") return renderTemplate(value, scope);
  if (Array.isArray(value)) return value.map((v) => resolveDeep(v, scope));
  if (value && typeof value === "object") {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) out[k] = rawKeys.includes(k) ? v : resolveDeep(v, scope);
    return out;
  }
  return value;
}

/** Yields every template expression found inside a JSON value (for validation). */
export function* templateExpressions(value: Json, rawKeys: readonly string[] = []): Generator<string> {
  if (typeof value === "string") {
    for (const m of value.matchAll(TEMPLATE_RE)) yield m[1]!.trim();
  } else if (Array.isArray(value)) {
    for (const v of value) yield* templateExpressions(v);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) if (!rawKeys.includes(k)) yield* templateExpressions(v);
  }
}

/**
 * Checks all templates in a config: returns syntax errors and the set of referenced step ids.
 * Pure static analysis: nothing is evaluated.
 */
export function analyseTemplates(config: Json, rawKeys: readonly string[] = []): { errors: string[]; refs: Set<string> } {
  const errors: string[] = [];
  const refs = new Set<string>();
  for (const expr of templateExpressions(config, rawKeys)) {
    try {
      parseExpression(expr);
      for (const r of collectStepRefs(expr)) refs.add(r);
    } catch (e) {
      errors.push(`{{ ${expr} }}: ${(e as Error).message}`);
    }
  }
  return { errors, refs };
}

/** True when any template in the config reads `memory` (such steps are never cached). */
export function readsMemory(config: Json, rawKeys: readonly string[] = []): boolean {
  for (const expr of templateExpressions(config, rawKeys)) if (/\bmemory\s*[.[]/.test(expr)) return true;
  return false;
}
