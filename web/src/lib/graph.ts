/**
 * Conversions between StepBoard graphs and React Flow nodes/edges, plus small helpers.
 */
import type { Edge as FlowEdge, Node as FlowNode } from "@xyflow/react";
import type { CatalogStep, Edge, JsonObject, StepNode, WorkflowGraph } from "../types.ts";

/** Data carried by each React Flow node: the StepNode itself (position lives on the flow node). */
export type StepFlowNode = FlowNode<{ step: StepNode }, "step">;

/** Branch handles for a node, or null for a single default output (mirrors the server rule). */
export function handlesFor(step: StepNode, catalog: Map<string, CatalogStep>): string[] | null {
  const def = catalog.get(step.type);
  if (!def) return null;
  if (def.dynamicHandles) {
    const rows = Array.isArray(step.config.branches) ? step.config.branches : [];
    return rows
      .map((b) => (b && typeof b === "object" && !Array.isArray(b) ? String((b as JsonObject).name ?? "").trim() : ""))
      .filter((n) => /^[\w-]+$/.test(n));
  }
  return def.staticHandles;
}

/** Turns a StepBoard graph into React Flow state. */
export function toFlow(graph: WorkflowGraph): { nodes: StepFlowNode[]; edges: FlowEdge[] } {
  return {
    nodes: graph.nodes.map((s) => ({ id: s.id, type: "step", position: s.position, data: { step: s } })),
    edges: graph.edges.map((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle ?? null })),
  };
}

/** Turns React Flow state back into a StepBoard graph (positions rounded to keep diffs clean). */
export function fromFlow(nodes: StepFlowNode[], edges: FlowEdge[]): WorkflowGraph {
  return {
    nodes: nodes.map((n) => ({ ...n.data.step, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) } })),
    edges: edges.map((e): Edge => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle ?? null })),
  };
}

/** A unique, expression-friendly step id derived from a label (e.g. "AI Prompt" → ai_prompt_2). */
export function uniqueStepId(label: string, taken: Set<string>): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "step";
  const safe = /^\d/.test(base) ? `s_${base}` : base;
  if (!taken.has(safe)) return safe;
  for (let i = 2; ; i++) if (!taken.has(`${safe}_${i}`)) return `${safe}_${i}`;
}

/** Creates a fresh step of the given type at a position. */
export function createStep(def: CatalogStep, taken: Set<string>, position: { x: number; y: number }): StepNode {
  return { id: uniqueStepId(def.label, taken), type: def.type, name: def.label, config: structuredClone(def.defaults), position };
}

/** Stable edge id for a connection. */
export function edgeId(source: string, target: string, handle: string | null | undefined): string {
  return `e_${source}_${target}_${handle ?? "out"}_${Math.random().toString(36).slice(2, 6)}`;
}
