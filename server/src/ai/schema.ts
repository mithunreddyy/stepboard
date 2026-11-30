/**
 * A small, dependency-free shape checker for AI JSON answers. It understands the subset of
 * JSON Schema that covers what models get wrong (types, required fields, list and text sizes,
 * fixed choices) and ignores every other keyword, which `checkSchema` reports.
 */
import type { Json, JsonObject } from "../engine/types.ts";

/** Keywords the validator applies. */
export const SUPPORTED_KEYWORDS = ["type", "properties", "required", "additionalProperties", "items", "enum", "minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum"];

const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const COUNTS = ["minItems", "maxItems", "minLength", "maxLength"];

/** The JSON kind of a value as named in messages. */
function kindOf(v: Json): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** Whether a value is of a schema type (`integer` is a whole `number`). */
function isType(v: Json, type: string): boolean {
  if (type === "integer") return typeof v === "number" && Number.isInteger(v);
  return kindOf(v) === type;
}

/** "a", "a or b", "a, b or c". */
function either(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

function isObject(v: unknown): v is JsonObject {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Reports a malformed schema (errors) and keywords the validator will not apply (ignored). */
export function checkSchema(schema: Json): { errors: string[]; ignored: string[] } {
  const errors: string[] = [];
  const ignored: string[] = [];
  const walk = (s: Json, path: string) => {
    if (!isObject(s)) {
      errors.push(`${path}: a schema must be an object`);
      return;
    }
    const unknown = Object.keys(s).filter((k) => !SUPPORTED_KEYWORDS.includes(k));
    for (const k of unknown) ignored.push(`${path}: ${k}`);
    if ("type" in s) {
      const list = Array.isArray(s.type) ? s.type : [s.type];
      for (const t of list) if (typeof t !== "string" || !TYPES.has(t)) errors.push(`${path}.type: unknown type '${String(t)}'`);
    }
    if ("required" in s && !(Array.isArray(s.required) && s.required.every((r) => typeof r === "string"))) errors.push(`${path}.required: must be a list of field names`);
    if ("enum" in s && !Array.isArray(s.enum)) errors.push(`${path}.enum: must be a list`);
    for (const k of COUNTS) if (k in s && !(typeof s[k] === "number" && Number.isInteger(s[k]) && (s[k] as number) >= 0)) errors.push(`${path}.${k}: must be a whole number, 0 or more`);
    for (const k of ["minimum", "maximum"]) if (k in s && typeof s[k] !== "number") errors.push(`${path}.${k}: must be a number`);
    if ("additionalProperties" in s && typeof s.additionalProperties !== "boolean") ignored.push(`${path}: additionalProperties (only false is checked)`);
    if ("properties" in s) {
      if (!isObject(s.properties)) errors.push(`${path}.properties: must be an object`);
      else for (const [k, sub] of Object.entries(s.properties)) walk(sub, `${path}.properties.${k}`);
    }
    if ("items" in s) {
      if (!isObject(s.items)) errors.push(`${path}.items: must be an object`);
      else walk(s.items, `${path}.items`);
    }
  };
  walk(schema, "$");
  return { errors, ignored: [...new Set(ignored)] };
}

/** Path of an object field, quoting names that are not plain identifiers. */
function field(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

/** Every way `value` fails `schema`, in document order, as `$.path: expected …, got …`. */
export function validateShape(value: Json, schema: JsonObject): string[] {
  const out: string[] = [];
  const walk = (v: Json, s: JsonObject, path: string) => {
    if ("type" in s) {
      const types = (Array.isArray(s.type) ? s.type : [s.type]).filter((t): t is string => typeof t === "string");
      if (types.length && !types.some((t) => isType(v, t))) {
        out.push(`${path}: expected ${either(types)}, got ${kindOf(v)}`);
        return;
      }
    }
    if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) {
      out.push(`${path}: expected one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}, got ${JSON.stringify(v)}`);
    }
    if (isObject(v)) {
      if (Array.isArray(s.required)) for (const r of s.required) if (typeof r === "string" && !(r in v)) out.push(`${field(path, r)}: expected a value, got nothing`);
      const props = isObject(s.properties) ? s.properties : {};
      for (const [k, sub] of Object.entries(props)) if (k in v && isObject(sub)) walk(v[k]!, sub, field(path, k));
      if (s.additionalProperties === false) for (const k of Object.keys(v)) if (!(k in props)) out.push(`${field(path, k)}: expected no such field, got ${kindOf(v[k]!)}`);
    }
    if (Array.isArray(v)) {
      if (typeof s.minItems === "number" && v.length < s.minItems) out.push(`${path}: expected at least ${s.minItems} items, got ${v.length}`);
      if (typeof s.maxItems === "number" && v.length > s.maxItems) out.push(`${path}: expected at most ${s.maxItems} items, got ${v.length}`);
      if (isObject(s.items)) v.forEach((item, i) => walk(item, s.items as JsonObject, `${path}[${i}]`));
    }
    if (typeof v === "string") {
      const n = [...v].length;
      if (typeof s.minLength === "number" && n < s.minLength) out.push(`${path}: expected at least ${s.minLength} characters, got ${n}`);
      if (typeof s.maxLength === "number" && n > s.maxLength) out.push(`${path}: expected at most ${s.maxLength} characters, got ${n}`);
    }
    if (typeof v === "number") {
      if (typeof s.minimum === "number" && v < s.minimum) out.push(`${path}: expected at least ${s.minimum}, got ${v}`);
      if (typeof s.maximum === "number" && v > s.maximum) out.push(`${path}: expected at most ${s.maximum}, got ${v}`);
    }
  };
  walk(value, schema, "$");
  return out;
}
