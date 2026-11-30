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

/** Yields every string inside a JSON value that contains a template. */
function* templateStrings(value: Json, rawKeys: readonly string[] = []): Generator<string> {
  if (typeof value === "string") {
    if (value.includes("{{")) yield value;
  } else if (Array.isArray(value)) {
    for (const v of value) yield* templateStrings(v);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) if (!rawKeys.includes(k)) yield* templateStrings(v);
  }
}

/** Whether an expression parses. */
function parses(expr: string): boolean {
  try {
    parseExpression(expr);
    return true;
  } catch {
    return false;
  }
}

/**
 * Braces doubled up around templates, a common model slip, as positions in `text`: a third `{`
 * opening a template (`{{{ x }}`, when the expression only parses without it), and a `}` after
 * a template's `}}` that closes nothing in the surrounding text. `{"n": {{ x }}}` is fine: its
 * last `}` closes the object.
 */
function strayBraces(text: string): { open: number[]; close: number[] } {
  const open: number[] = [];
  const close: number[] = [];
  const spans = [...text.matchAll(TEMPLATE_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length, inner: m[1]! }));
  for (const sp of spans) if (sp.inner.startsWith("{") && !parses(sp.inner.trim()) && parses(sp.inner.slice(1).trim())) open.push(sp.start + 2);
  let depth = 0;
  let afterTemplate = false;
  for (let i = 0; i < text.length; i++) {
    const sp = spans.find((x) => x.start === i);
    if (sp) {
      i = sp.end - 1;
      afterTemplate = true;
      continue;
    }
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      if (depth > 0) depth--;
      else if (afterTemplate) close.push(i);
      continue;
    }
    afterTemplate = false;
  }
  return { open, close };
}

/** The text, or about 60 characters of it around `at` when it is long. */
function excerpt(text: string, at: number): string {
  if (text.length <= 60) return text;
  const from = Math.max(0, at - 30);
  return `${from > 0 ? "..." : ""}${text.slice(from, from + 60)}${from + 60 < text.length ? "..." : ""}`;
}

/** Drops braces doubled up around templates (`{{{ x }}}` becomes `{{ x }}`), a common model slip. */
export function fixBraces(value: Json, rawKeys: readonly string[] = []): Json {
  if (typeof value === "string") {
    if (!value.includes("{{")) return value;
    const { open, close } = strayBraces(value);
    const drop = new Set([...open, ...close]);
    return drop.size ? [...value].filter((_, i) => !drop.has(i)).join("") : value;
  }
  if (Array.isArray(value)) return value.map((v) => fixBraces(v));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rawKeys.includes(k) ? v : fixBraces(v)]));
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
  for (const text of templateStrings(config, rawKeys)) {
    const { open, close } = strayBraces(text);
    if (open.length) errors.push(`Template has an extra '{' before '{{': ${excerpt(text, open[0]!)}`);
    if (close.length) errors.push(`Template has an extra '}' after '}}': ${excerpt(text, close[0]!)}`);
    for (const m of text.matchAll(TEMPLATE_RE)) {
      if (open.includes(m.index + 2)) continue; // reported above
      const expr = m[1]!.trim();
      try {
        parseExpression(expr);
        for (const r of collectStepRefs(expr)) refs.add(r);
      } catch (e) {
        errors.push(`{{ ${expr} }}: ${(e as Error).message}`);
      }
    }
  }
  return { errors, refs };
}

/** True when any template in the config reads `memory` (such steps are never cached). */
export function readsMemory(config: Json, rawKeys: readonly string[] = []): boolean {
  for (const expr of templateExpressions(config, rawKeys)) if (/\bmemory\s*[.[]/.test(expr)) return true;
  return false;
}
