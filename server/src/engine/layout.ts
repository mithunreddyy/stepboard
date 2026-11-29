/**
 * Automatic board layout (used by the Composer and the "Tidy" button).
 *
 * A compact layered (Sugiyama-style) layout:
 *  1. Layering by longest path from the roots, so every edge points to a later column.
 *  2. Crossing reduction with a few barycenter sweeps: each node is ordered by the average
 *     position of its neighbours in the previous column (forward) or next column (backward).
 *  3. Coordinates: columns left→right, rows centred around the middle.
 */
import { indexGraph, topologicalOrder } from "./graph.ts";
import type { WorkflowGraph } from "./types.ts";

/** Horizontal spacing between columns and vertical spacing between rows (px). */
const COL_W = 300;
const ROW_H = 150;

/** Returns a copy of the graph with fresh node positions. Cyclic leftovers go in a final column. */
export function autoLayout(graph: WorkflowGraph): WorkflowGraph {
  const index = indexGraph(graph);
  const { order, cyclic } = topologicalOrder(index);
  const layer = new Map<string, number>();
  for (const id of order) {
    let l = 0;
    for (const e of index.incoming.get(id) ?? []) l = Math.max(l, (layer.get(e.source) ?? 0) + 1);
    layer.set(id, l);
  }
  const maxLayer = Math.max(0, ...layer.values());
  for (const id of cyclic) layer.set(id, maxLayer + 1);

  const columns: string[][] = [];
  for (const n of graph.nodes) (columns[layer.get(n.id)!] ??= []).push(n.id);

  /** Position of each node within its column (recomputed after every sweep). */
  const pos = new Map<string, number>();
  /** Records the current row of every node. */
  const record = () => columns.forEach((col) => col?.forEach((id, i) => pos.set(id, i)));
  record();
  /** Average row of a node's neighbours; NaN when it has none (keeps current place). */
  const barycenter = (id: string, dir: "in" | "out") => {
    const edges = dir === "in" ? index.incoming.get(id) ?? [] : index.outgoing.get(id) ?? [];
    const ps = edges.map((e) => pos.get(dir === "in" ? e.source : e.target)!).filter((p) => p !== undefined);
    return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : Number.NaN;
  };
  for (let sweep = 0; sweep < 4; sweep++) {
    const forward = sweep % 2 === 0;
    const idxs = columns.map((_, i) => i);
    for (const c of forward ? idxs.slice(1) : idxs.reverse().slice(1)) {
      const col = columns[c];
      if (!col) continue;
      const bc = new Map(col.map((id) => [id, barycenter(id, forward ? "in" : "out")]));
      col.sort((a, b) => {
        const ba = bc.get(a)!;
        const bb = bc.get(b)!;
        return (Number.isNaN(ba) ? pos.get(a)! : ba) - (Number.isNaN(bb) ? pos.get(b)! : bb);
      });
      record();
    }
  }

  const nodes = graph.nodes.map((n) => {
    const c = layer.get(n.id)!;
    const col = columns[c]!;
    const row = col.indexOf(n.id);
    return { ...n, position: { x: 80 + c * COL_W, y: 240 + (row - (col.length - 1) / 2) * ROW_H } };
  });
  return { nodes, edges: graph.edges };
}
