/**
 * Small builders that keep test graphs readable.
 */
import type { Edge, JsonObject, StepNode, WorkflowGraph } from "../src/engine/types.ts";

/** Creates a step node with a default position. */
export function step(id: string, type: string, config: JsonObject = {}, extra: Partial<StepNode> = {}): StepNode {
  return { id, type, name: id, config, position: { x: 0, y: 0 }, ...extra };
}

/** Creates an edge; `handle` selects a named branch. */
export function edge(source: string, target: string, handle: string | null = null): Edge {
  return { id: `${source}->${target}${handle ? `:${handle}` : ""}`, source, target, sourceHandle: handle };
}

/** Bundles nodes and edges into a graph. */
export function graph(nodes: StepNode[], edges: Edge[]): WorkflowGraph {
  return { nodes, edges };
}
