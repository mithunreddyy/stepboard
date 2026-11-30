/**
 * Steps that use the workflow's memory: Remember (write a value that later runs can read as
 * `{{ memory.key }}`) and Only new items (pass on just the items earlier runs have not handled).
 */
import { createHash } from "node:crypto";
import { MEMORY_KEY } from "../db/repositories.ts";
import { toText } from "../engine/expression.ts";
import type { StepDefinition } from "../engine/step-definition.ts";
import type { Issue, Json, JsonObject, RunEvent, StepNode, WorkflowGraph } from "../engine/types.ts";

/** Default and upper bound of how many items `append` keeps. */
const KEEP_DEFAULT = 100;
const KEEP_MAX = 10_000;

/** Key problems are reported on the board; a key built from a template is checked when it runs. */
function checkKey(node: StepNode): Issue[] {
  const key = toText(node.config.key);
  if (key.includes("{{") || MEMORY_KEY.test(key)) return [];
  return [{ level: "error", nodeId: node.id, message: "Remember: key must be letters, digits or _ (up to 64)" }];
}

/** Writes one value to the workflow's memory and outputs what is now stored. */
export const rememberStep: StepDefinition = {
  type: "remember",
  label: "Remember",
  category: "Data",
  description: "Saves a value that later runs read as {{ memory.<key> }}. Set replaces it, Append adds to a list, Increment adds a number. Templates see memory as it was when the run started.",
  fields: [
    { key: "key", label: "Key", kind: "text", help: "Letters, digits or _, e.g. last_seen" },
    { key: "mode", label: "Mode", kind: "select", options: ["set", "append", "increment"] },
    { key: "value", label: "Value", kind: "json", template: true },
    { key: "keepLast", label: "Keep the last", kind: "number", help: "Older list items are dropped.", when: { mode: ["append"] } },
  ],
  defaults: () => ({ key: "last_value", mode: "set", value: "{{ input }}", keepLast: KEEP_DEFAULT }),
  handles: () => null,
  cacheable: () => false,
  retryable: false,
  baseWeightMs: 2,
  validate: checkKey,
  async run(config, ctx) {
    const key = toText(config.key);
    const value = (config.value ?? null) as Json;
    const mode = toText(config.mode) || "set";
    let stored: Json = value;
    if (mode === "append") {
      const old = ctx.memory.read(key);
      const list = old === undefined ? [] : Array.isArray(old) ? old : [old];
      const keep = Math.min(KEEP_MAX, Math.max(1, Math.floor(Number(config.keepLast) || KEEP_DEFAULT)));
      stored = [...list, value].slice(-keep);
    } else if (mode === "increment") {
      if (typeof value !== "number") throw new Error(`Remember: increment needs a number, got ${JSON.stringify(value)}`);
      const old = ctx.memory.read(key);
      stored = (typeof old === "number" ? old : 0) + value;
    }
    ctx.memory.write(key, stored);
    return { output: stored };
  },
};

/** JSON text with object keys sorted, so `{a,b}` and `{b,a}` are the same item. */
function canonical(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k]!)}`).join(",")}}`;
  return JSON.stringify(v);
}

/** Follows a dotted path (`a.b`, `list.0`); undefined when any part is missing. */
function at(item: Json, path: string): Json | undefined {
  let cur: Json | undefined = item;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[Number(part)] : (cur as JsonObject)[part];
  }
  return cur;
}

/** SHA-256 of an item's identity; a blank or missing path uses the whole item. */
export function identityHash(item: Json, path: string): { hash: string; fellBack: boolean } {
  const p = path.trim();
  const picked = p ? at(item, p) : item;
  const fellBack = p !== "" && picked === undefined;
  return { hash: createHash("sha256").update(canonical(fellBack ? item : picked!)).digest("hex"), fellBack };
}

/** The kind of a JSON value, as named in error messages. */
function kindOf(v: Json): string {
  return v === null ? "null" : Array.isArray(v) ? "list" : typeof v;
}

/** Splits a list into items earlier successful runs have not passed on, and those they have. */
export const onlyNewStep: StepDefinition = {
  type: "only_new",
  label: "Only new items",
  category: "Data",
  description: "Passes on only the items earlier runs have not handled, as {{ steps.<id>.new }}. Items count as handled when the run succeeds, so a failed run retries them next time.",
  fields: [
    { key: "items", label: "Items", kind: "text", template: true, help: "A list, e.g. {{ steps.fetch.body.items }}" },
    { key: "identity", label: "Identity field", kind: "text", help: "The field that tells items apart, e.g. id or link. Blank compares whole items." },
  ],
  defaults: () => ({ items: "{{ input.items }}", identity: "id" }),
  outputFields: () => ["new", "seen", "counts"],
  handles: () => null,
  cacheable: () => false,
  retryable: false,
  baseWeightMs: 5,
  async run(config, ctx) {
    const items = (config.items ?? null) as Json;
    if (!Array.isArray(items)) throw new Error(`Only new items: items must be a list, got ${kindOf(items)}`);
    const path = toText(config.identity);
    const hashed = items.map((item) => ({ item, ...identityHash(item, path) }));
    if (hashed.some((h) => h.fellBack)) ctx.log(`Some items have no '${path.trim()}'; those are compared as whole items`);
    const known = ctx.memory.known(ctx.node.id, [...new Set(hashed.map((h) => h.hash))]);
    const fresh: Json[] = [];
    const seen: Json[] = [];
    const taken = new Set<string>();
    for (const h of hashed) {
      if (known.has(h.hash) || taken.has(h.hash)) seen.push(h.item);
      else {
        taken.add(h.hash);
        fresh.push(h.item);
      }
    }
    return { output: { new: fresh, seen, counts: { new: fresh.length, seen: seen.length } } };
  },
};

/**
 * Identities to record once a run has succeeded: for every Only new items step that really ran
 * in this run (not seeded from an earlier one), the hashes of its new and seen items, using the
 * identity path it ran with. Pass events whose data has already been unredacted.
 */
export function seenToCommit(graph: WorkflowGraph, events: RunEvent[]): { stepId: string; hashes: string[] }[] {
  const out: { stepId: string; hashes: string[] }[] = [];
  for (const node of graph.nodes) {
    if (node.type !== onlyNewStep.type) continue;
    const mine = events.filter((e) => e.nodeId === node.id);
    const done = mine.find((e) => e.type === "step.completed" && !e.data?.seeded);
    const output = done?.data?.output as JsonObject | undefined;
    if (!output || !Array.isArray(output.new) || !Array.isArray(output.seen)) continue;
    const started = mine.filter((e) => e.type === "step.started" && e.seq < done!.seq).at(-1);
    const config = started?.data?.config as JsonObject | null | undefined;
    const path = toText(config && typeof config.identity === "string" ? config.identity : node.config.identity);
    const hashes = [...new Set([...output.new, ...output.seen].map((item) => identityHash(item, path).hash))];
    if (hashes.length) out.push({ stepId: node.id, hashes });
  }
  return out;
}
