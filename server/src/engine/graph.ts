/**
 * Static graph algorithms: validation, topological order, reachability, and the
 * critical-path ranking that drives the scheduler.
 */
import type { StepRegistry } from "./step-definition.ts";
import { INTERVAL_UNITS, isTimeZone, parseCron } from "../triggers/cron.ts";
import { toText } from "./expression.ts";
import { collectStepFields } from "./expression.ts";
import { analyseTemplates, templateExpressions } from "./template.ts";
import type { Edge, Issue, Json, StepNode, WorkflowGraph } from "./types.ts";

/** Pre-computed adjacency for a graph; built once per run/validation. */
export interface GraphIndex {
  nodes: Map<string, StepNode>;
  outgoing: Map<string, Edge[]>;
  incoming: Map<string, Edge[]>;
}

/** Builds adjacency maps. Edges pointing at unknown nodes are ignored here (validation reports them). */
export function indexGraph(graph: WorkflowGraph): GraphIndex {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const outgoing = new Map<string, Edge[]>();
  const incoming = new Map<string, Edge[]>();
  for (const n of graph.nodes) {
    outgoing.set(n.id, []);
    incoming.set(n.id, []);
  }
  for (const e of graph.edges) {
    if (!nodes.has(e.source) || !nodes.has(e.target)) continue;
    outgoing.get(e.source)!.push(e);
    incoming.get(e.target)!.push(e);
  }
  return { nodes, outgoing, incoming };
}

/**
 * Kahn's algorithm. Returns nodes in dependency order plus any nodes left over, which are
 * exactly the ones on (or downstream of) a cycle.
 */
export function topologicalOrder(index: GraphIndex): { order: string[]; cyclic: string[] } {
  const indeg = new Map<string, number>();
  for (const [id, edges] of index.incoming) indeg.set(id, edges.length);
  const queue = [...indeg].filter(([, d]) => d === 0).map(([id]) => id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const e of index.outgoing.get(id) ?? []) {
      const d = indeg.get(e.target)! - 1;
      indeg.set(e.target, d);
      if (d === 0) queue.push(e.target);
    }
  }
  const placed = new Set(order);
  return { order, cyclic: [...index.nodes.keys()].filter((id) => !placed.has(id)) };
}

/** Breadth-first walk following edges forward (`down`) or backward (`up`); excludes the start. */
function walk(index: GraphIndex, start: string, dir: "up" | "down"): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop()!;
    const edges = dir === "down" ? index.outgoing.get(id) : index.incoming.get(id);
    for (const e of edges ?? []) {
      const next = dir === "down" ? e.target : e.source;
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return seen;
}

/** All steps that can run before `id` (transitive predecessors). */
export function ancestors(index: GraphIndex, id: string): Set<string> {
  return walk(index, id, "up");
}

/** All steps that run after `id` (transitive successors). */
export function descendants(index: GraphIndex, id: string): Set<string> {
  return walk(index, id, "down");
}

/**
 * Upward rank (as in HEFT list scheduling): rank(n) = w(n) + max over successors rank(s).
 * It is the length of the heaviest path from n to any sink, so higher rank = more urgent.
 * `weightOf` supplies learned durations; computed in reverse topological order in O(V+E).
 */
export function upwardRanks(index: GraphIndex, weightOf: (node: StepNode) => number): Map<string, number> {
  const { order } = topologicalOrder(index);
  const rank = new Map<string, number>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!;
    let best = 0;
    for (const e of index.outgoing.get(id) ?? []) best = Math.max(best, rank.get(e.target) ?? 0);
    rank.set(id, weightOf(index.nodes.get(id)!) + best);
  }
  return rank;
}

/**
 * A step's remaining work while a run goes: finished (or skipped, failed, cancelled) steps cost
 * nothing, a ready step whose result is already cached costs 1 ms, a running step costs what is
 * left of its estimate (at least a tenth of it, since estimates run short), the rest their estimate.
 */
export function liveWeight(estimate: number, state: "pending" | "ready" | "running" | "done", elapsedMs: number, cached: boolean): number {
  if (state === "done") return 0;
  if (state === "ready" && cached) return 1;
  if (state === "running") return Math.max(estimate - elapsedMs, estimate * 0.1);
  return estimate;
}

/** The critical path: start at the highest-ranked root and keep following the highest-ranked child. */
export function criticalPath(index: GraphIndex, ranks: Map<string, number>): string[] {
  const roots = [...index.nodes.keys()].filter((id) => (index.incoming.get(id) ?? []).length === 0);
  if (!roots.length) return [];
  let current = roots.reduce((a, b) => ((ranks.get(a) ?? 0) >= (ranks.get(b) ?? 0) ? a : b));
  const path = [current];
  for (;;) {
    const next = (index.outgoing.get(current) ?? []).map((e) => e.target);
    if (!next.length) return path;
    current = next.reduce((a, b) => ((ranks.get(a) ?? 0) >= (ranks.get(b) ?? 0) ? a : b));
    if (path.includes(current)) return path;
    path.push(current);
  }
}

/**
 * Code steps only see the fields declared in their Inputs. Reading `inputs.x` with no `x`
 * declared silently yields undefined, a common slip for people and small models alike.
 */
export function checkCodeInputs(n: StepNode): Issue[] {
  const declared = n.config.inputs && typeof n.config.inputs === "object" && !Array.isArray(n.config.inputs) ? Object.keys(n.config.inputs) : [];
  const used = new Set([...String(n.config.code ?? "").matchAll(/\binputs\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]!));
  return [...used]
    .filter((k) => !declared.includes(k))
    .map((k) => ({ level: "warning" as const, nodeId: n.id, message: `'${n.name}' reads inputs.${k}, but its Inputs have no '${k}' field` }));
}

/** A bad or empty schedule would otherwise never fire, silently. */
function checkSchedule(t: StepNode): Issue[] {
  const issues: Issue[] = [];
  const err = (message: string) => issues.push({ level: "error", nodeId: t.id, message });
  const tz = t.config.timezone;
  if (tz !== undefined && tz !== null && !(typeof tz === "string" && isTimeZone(tz))) err(`Unknown time zone '${String(tz)}'`);
  if (t.config.scheduleType === "interval") {
    const amount = Number(t.config.everyAmount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 1000) err("Schedule: every must be 1 to 1000");
    if (!INTERVAL_UNITS.includes(String(t.config.everyUnit ?? ""))) err("Schedule: every unit must be minutes, hours, days or weeks");
    return issues;
  }
  try {
    parseCron(String(t.config.cron ?? ""));
  } catch (e) {
    err(`Schedule: ${(e as Error).message}`);
  }
  return issues;
}

/** Step ids must be usable as `steps.<id>` in expressions. */
const ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Names read as `secrets.<name>` anywhere in a step's config strings. */
function secretRefs(config: unknown): Set<string> {
  const out = new Set<string>();
  const text = JSON.stringify(config ?? null);
  for (const m of text.matchAll(/\bsecrets\s*\.\s*([a-z0-9_]+)/g)) out.add(m[1]!);
  return out;
}

/** Names read as `files.<name>` or `files['<name>']` inside a step's `{{ }}` expressions. */
function fileRefs(config: Json, rawKeys: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const text of templateExpressions(config, rawKeys)) for (const m of text.matchAll(/\bfiles\s*(?:\.\s*([A-Za-z0-9_]+)|\[\s*["']([A-Za-z0-9_]+)["']\s*\])/g)) out.add((m[1] ?? m[2])!);
  return out;
}

/** Reads of `steps.<id>.<field>` where that step's output never has the field. */
function fieldIssues(n: StepNode, rawKeys: readonly string[], graph: WorkflowGraph, registry: StepRegistry): Issue[] {
  const issues: Issue[] = [];
  const seen = new Set<string>();
  for (const expr of templateExpressions(n.config, rawKeys)) {
    let reads: { step: string; field: string; sub?: string }[];
    try {
      reads = collectStepFields(expr);
    } catch {
      continue; // syntax errors are reported by analyseTemplates
    }
    for (const { step, field, sub } of reads) {
      const target = graph.nodes.find((x) => x.id === step);
      const def = target && registry.get(target.type);
      if (sub !== undefined) {
        const data = field === "data" && target ? def?.dataFields?.(target) : null;
        if (data && !data.includes(sub) && !seen.has(`${step}.data.${sub}`)) {
          seen.add(`${step}.data.${sub}`);
          issues.push({ level: "error", nodeId: n.id, message: `Reads steps.${step}.data.${sub}, but the JSON schema of '${target!.name}' (${def!.label}) has ${data.join(", ")}` });
        }
        continue;
      }
      const fields = target && def?.outputFields?.(target);
      // `error` is what any step outputs when it fails with "Keep going on failure".
      if (!fields || fields.includes(field) || field === "error" || seen.has(`${step}.${field}`)) continue;
      seen.add(`${step}.${field}`);
      issues.push({ level: "error", nodeId: n.id, message: `Reads steps.${step}.${field}, but '${target.name}' (${def!.label}) outputs ${fields.join(", ")}` });
    }
  }
  return issues;
}

/**
 * Full static validation. Errors block a run; warnings are shown on the board.
 * Checks: ids, unknown types, single trigger, dangling edges, branch handles, cycles,
 * reachability, template syntax, and that every `steps.X` reference points upstream.
 */
export function validateGraph(graph: WorkflowGraph, registry: StepRegistry, secretNames?: Set<string>, fileNames?: Set<string>): Issue[] {
  const issues: Issue[] = [];
  const linked = new Set(graph.files ?? []);
  if (fileNames) for (const f of linked) if (!fileNames.has(f)) issues.push({ level: "error", message: `File '${f}' is not in the library` });
  const seen = new Set<string>();
  for (const n of graph.nodes) {
    if (!ID_RE.test(n.id)) issues.push({ level: "error", nodeId: n.id, message: `Step id '${n.id}' must be letters, digits or _ and not start with a digit` });
    if (seen.has(n.id)) issues.push({ level: "error", nodeId: n.id, message: `Duplicate step id '${n.id}'` });
    seen.add(n.id);
    if (!registry.has(n.type)) issues.push({ level: "error", nodeId: n.id, message: `Unknown step type '${n.type}'` });
  }
  const triggers = graph.nodes.filter((n) => n.type === "trigger");
  if (triggers.length !== 1) issues.push({ level: "error", message: `A workflow needs exactly one trigger step (found ${triggers.length})` });
  const outputs = graph.nodes.filter((n) => n.type === "output");
  if (outputs.length > 1) issues.push({ level: "error", message: "A workflow can have at most one output step" });

  const index = indexGraph(graph);
  for (const e of graph.edges) {
    if (!index.nodes.has(e.source) || !index.nodes.has(e.target)) {
      issues.push({ level: "error", edgeId: e.id, message: `Edge ${e.id} points at a missing step` });
      continue;
    }
    if (e.source === e.target) issues.push({ level: "error", edgeId: e.id, message: "A step cannot connect to itself" });
    const src = index.nodes.get(e.source)!;
    const def = registry.get(src.type);
    const handles = def?.handles(src) ?? null;
    if (handles && !handles.includes(e.sourceHandle ?? "")) {
      issues.push({ level: "error", edgeId: e.id, nodeId: src.id, message: `'${src.name}' has no branch '${e.sourceHandle ?? "(default)"}' (expected one of ${handles.join(", ")})` });
    }
  }
  for (const t of triggers) {
    if ((index.incoming.get(t.id) ?? []).length) issues.push({ level: "error", nodeId: t.id, message: "The trigger cannot have incoming edges" });
    if (t.config.kind === "schedule") issues.push(...checkSchedule(t));
  }

  const { cyclic } = topologicalOrder(index);
  if (cyclic.length) issues.push({ level: "error", message: `Cycle detected involving: ${cyclic.join(", ")}` });

  const trigger = triggers[0];
  const reachable = trigger ? descendants(index, trigger.id) : new Set<string>();
  for (const n of graph.nodes) {
    if (trigger && n.id !== trigger.id && !reachable.has(n.id)) issues.push({ level: "warning", nodeId: n.id, message: `'${n.name}' is not connected to the trigger and will never run` });
    const def = registry.get(n.type);
    if (!def) continue;
    if (n.type === "code") issues.push(...checkCodeInputs(n));
    if (def.validate) issues.push(...def.validate(n).map((i) => ({ ...i, nodeId: i.nodeId ?? n.id })));
    const { errors, refs } = analyseTemplates(n.config, def.rawKeys);
    for (const err of errors) issues.push({ level: "error", nodeId: n.id, message: err });
    if (secretNames) for (const name of secretRefs(n.config)) if (!secretNames.has(name)) issues.push({ level: "error", nodeId: n.id, message: `Unknown secret '${name}'` });
    if (n.type === "read_file" && !linked.has(toText(n.config.file))) issues.push({ level: "error", nodeId: n.id, message: n.config.file ? `Read file: '${toText(n.config.file)}' is not one of this workflow's files` : "Read file: choose one of this workflow's files" });
    issues.push(...fieldIssues(n, def.rawKeys ?? [], graph, registry));
    for (const name of fileRefs(n.config, def.rawKeys ?? [])) if (!linked.has(name)) issues.push({ level: "error", nodeId: n.id, message: `Step reads files.${name}, but this workflow does not use that file` });
    if (!cyclic.length) {
      const up = ancestors(index, n.id);
      for (const r of refs) {
        if (!index.nodes.has(r)) issues.push({ level: "error", nodeId: n.id, message: `References unknown step '${r}'` });
        else if (!up.has(r)) issues.push({ level: "error", nodeId: n.id, message: `References '${r}', which is not upstream of '${n.name}'` });
      }
    }
  }
  return issues;
}
