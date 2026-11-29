/**
 * Folds a run's journal into per-step state. Because it is a pure function of
 * (events, upToSeq), the time-travel scrubber is just this reducer with a smaller `upToSeq`.
 */
import type { Edge, Json, RunEvent, StepStatus, WorkflowGraph } from "../types.ts";

/** What the board shows for one step at a point in a run. */
export interface StepView {
  status: StepStatus;
  output?: Json;
  error?: string;
  attempt?: number;
  durationMs?: number;
  cached?: boolean;
  seeded?: boolean;
  handles?: string[] | null;
  logs: string[];
  config?: Json;
  waitingMessage?: string;
}

/** State of an edge for the overlay: control flowed (`live`), was pruned (`dead`) or not yet decided. */
export type EdgeView = "live" | "dead" | "idle" | "active";

/** Applies events with seq ≤ upToSeq and returns the step views. */
export function foldRun(events: RunEvent[], upToSeq = Number.POSITIVE_INFINITY): Map<string, StepView> {
  const steps = new Map<string, StepView>();
  /** Gets or creates the view for a step. */
  const view = (id: string) => {
    let v = steps.get(id);
    if (!v) {
      v = { status: "pending", logs: [] };
      steps.set(id, v);
    }
    return v;
  };
  for (const e of events) {
    if (e.seq > upToSeq) break;
    if (!e.nodeId) continue;
    const v = view(e.nodeId);
    const d = (e.data ?? {}) as Record<string, Json>;
    switch (e.type) {
      case "step.started":
        v.status = "running";
        v.attempt = Number(d.attempt) || 1;
        v.config = d.config;
        break;
      case "step.retry":
        v.logs.push(`Attempt ${d.attempt} failed: ${d.error}. Retrying in ${d.delayMs} ms`);
        break;
      case "step.log":
        v.logs.push(String(d.message));
        break;
      case "step.waiting":
        v.status = "waiting";
        v.waitingMessage = String(d.message ?? "");
        break;
      case "step.resumed":
        v.status = "running";
        v.logs.push(`Reviewer chose ${d.decision}${d.comment ? `: ${d.comment}` : ""}`);
        break;
      case "step.completed":
        v.status = "done";
        v.output = d.output;
        v.durationMs = typeof d.durationMs === "number" ? d.durationMs : undefined;
        v.cached = d.cached === true;
        v.seeded = d.seeded === true;
        v.handles = (d.handles as string[] | null) ?? null;
        break;
      case "step.skipped":
        v.status = "skipped";
        break;
      case "step.failed":
        v.status = d.cancelled ? "cancelled" : "failed";
        v.error = String(d.error ?? "");
        break;
    }
  }
  return steps;
}

/** Derives each edge's overlay state from its source/target step states. */
export function edgeStates(graph: WorkflowGraph, steps: Map<string, StepView>): Map<string, EdgeView> {
  const out = new Map<string, EdgeView>();
  for (const e of graph.edges as Edge[]) {
    const src = steps.get(e.source);
    const tgt = steps.get(e.target);
    if (!src || src.status === "pending" || src.status === "running" || src.status === "waiting") out.set(e.id, "idle");
    else if (src.status === "skipped" || src.status === "failed" || src.status === "cancelled") out.set(e.id, "dead");
    else {
      const live = !src.handles || src.handles.includes(e.sourceHandle ?? "");
      out.set(e.id, live ? (tgt?.status === "running" || tgt?.status === "waiting" ? "active" : "live") : "dead");
    }
  }
  return out;
}

/** Human-readable duration. */
export function formatMs(ms: number | undefined): string {
  if (ms === undefined) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** "3 minutes ago"-style relative time. */
export function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}
