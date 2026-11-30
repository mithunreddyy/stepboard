/**
 * Secret redaction. Values are swapped for `[secret:<name>]` before anything is journaled, cached
 * or returned, and swapped back when a journaled result is reused (fork, recovery).
 */
import type { Json } from "./types.ts";

/** Shorter values would redact ordinary words and numbers. */
const MIN_LENGTH = 4;

/** Secrets worth redacting, longest value first so a value containing another wins. */
function pairs(secrets: Record<string, string>): [string, string][] {
  return Object.entries(secrets)
    .filter(([, v]) => v.length >= MIN_LENGTH)
    .sort((a, b) => b[1].length - a[1].length);
}

/** Rewrites every string inside a JSON value; object keys are left alone. */
function mapStrings(value: Json, fn: (s: string) => string): Json {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  return value;
}

export function redact<T extends Json>(value: T, secrets: Record<string, string>): T {
  const list = pairs(secrets);
  if (!list.length) return value;
  return mapStrings(value, (s) => list.reduce((acc, [name, v]) => acc.split(v).join(`[secret:${name}]`), s)) as T;
}

export function unredact<T extends Json>(value: T, secrets: Record<string, string>): T {
  const list = pairs(secrets);
  if (!list.length) return value;
  return mapStrings(value, (s) => list.reduce((acc, [name, v]) => acc.split(`[secret:${name}]`).join(v), s)) as T;
}

/** True when any string inside `value` holds a secret value; such results are never cached. */
export function containsSecret(value: Json, secrets: Record<string, string>): boolean {
  const list = pairs(secrets);
  if (!list.length) return false;
  const text = JSON.stringify(value);
  return list.some(([, v]) => text.includes(JSON.stringify(v).slice(1, -1)));
}
