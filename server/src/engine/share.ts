/**
 * Moving a workflow between boards (the same JSON shape as `examples/`) and describing what
 * changed between two graphs.
 */
import { redact } from "./redact.ts";
import type { JsonObject, WorkflowGraph } from "./types.ts";

export interface SharedWorkflow {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  graph: WorkflowGraph;
}

/** The file for a workflow. A stored secret typed straight into a step is replaced by its name. */
export function exportWorkflow(wf: SharedWorkflow, secrets: Record<string, string>): SharedWorkflow {
  return redact({ id: wf.id, name: wf.name, description: wf.description, enabled: wf.enabled, graph: wf.graph } as unknown as JsonObject, secrets) as unknown as SharedWorkflow;
}

/** Step names added, removed and changed going from `before` to `after`. Moving a card is not a change. */
export function graphChanges(before: WorkflowGraph, after: WorkflowGraph): { added: string[]; removed: string[]; changed: string[]; rewired: boolean } {
  const of = (g: WorkflowGraph) => new Map(g.nodes.map((n) => [n.id, n]));
  const a = of(before);
  const b = of(after);
  const body = (n: WorkflowGraph["nodes"][number]) => {
    const { position: _p, ...rest } = n;
    return JSON.stringify(rest);
  };
  const wires = (g: WorkflowGraph) => g.edges.map((e) => `${e.source}>${e.sourceHandle ?? ""}>${e.target}`).sort().join();
  return {
    added: [...b.values()].filter((n) => !a.has(n.id)).map((n) => n.name),
    removed: [...a.values()].filter((n) => !b.has(n.id)).map((n) => n.name),
    changed: [...b.values()].filter((n) => a.has(n.id) && body(a.get(n.id)!) !== body(n)).map((n) => n.name),
    rewired: wires(before) !== wires(after),
  };
}
