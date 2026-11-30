/**
 * Content-addressed step memoisation ("incremental replay").
 *
 * A pure step's result is fully determined by its type, its resolved config (which already
 * contains every upstream value it reads, because templates are resolved first) and a salt.
 * Hashing those gives a key; if the key was seen before, the step is skipped and the stored
 * result reused. Editing one step therefore only recomputes that step and whatever its changed
 * output flows into; unchanged downstream steps still hit the cache.
 */
import { createHash } from "node:crypto";
import type { Json, JsonObject } from "./types.ts";

/** Bump to invalidate every cached result after a semantic change to step implementations. */
export const CACHE_SALT = "stepboard-v1";

/** A memoised step result. */
export interface CachedResult {
  output: Json;
  handles?: string[];
}

/** Storage backend for memoised results (SQLite in production, a Map in tests). */
export interface StepCache {
  get(key: string): CachedResult | undefined;
  set(key: string, value: CachedResult): void;
  /** Whether a result is stored, without counting a hit (used to rank ready steps). */
  has?(key: string): boolean;
}

/** JSON.stringify with sorted object keys, so logically equal configs hash identically. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** Computes the memo key for a step invocation. */
export function cacheKey(type: string, resolvedConfig: JsonObject): string {
  return createHash("sha256").update(stableStringify({ s: CACHE_SALT, type, config: resolvedConfig })).digest("hex");
}

/** In-memory cache, used by tests and as a fallback. */
export class MemoryCache implements StepCache {
  private map = new Map<string, CachedResult>();

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Returns a copy-safe cached result if present. */
  get(key: string): CachedResult | undefined {
    return this.map.get(key);
  }

  /** Stores a result. */
  set(key: string, value: CachedResult): void {
    this.map.set(key, value);
  }
}
