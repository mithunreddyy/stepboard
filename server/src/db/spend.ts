/**
 * Where time and AI tokens have gone, by workflow and step, from the runs still kept.
 */
import type { DatabaseSync } from "node:sqlite";
import { addUsage, type Usage } from "../engine/usage.ts";

export interface StepSpend {
  id: string;
  name: string;
  type: string;
  /** Times it actually ran (cached and reused results don't count). */
  runs: number;
  failures: number;
  /** Average time working; null for approvals, whose time is a person's. */
  averageMs: number | null;
  totalMs: number;
  usage: Usage | null;
}

export interface WorkflowSpend {
  id: string;
  name: string;
  runs: number;
  failedRuns: number;
  /** Calls this workflow's own steps made; child runs count under their own workflow. */
  usage: Usage | null;
  steps: StepSpend[];
}

interface Row {
  workflow_id: string;
  node_id: string;
  type: string;
  usage: string | null;
  duration: number | null;
  waited: number | null;
  reused: number | null;
  cancelled: number | null;
}

export function spend(db: DatabaseSync): WorkflowSpend[] {
  const workflows = db.prepare("SELECT id, name, graph FROM workflows").all() as { id: string; name: string; graph: string }[];
  const counts = new Map((db.prepare("SELECT workflow_id AS id, COUNT(*) AS runs, SUM(status = 'failed') AS failed FROM runs GROUP BY workflow_id").all() as { id: string; runs: number; failed: number }[]).map((r) => [r.id, r]));
  const rows = db
    .prepare(
      `SELECT r.workflow_id, e.node_id, e.type, json_extract(e.data, '$.usage') AS usage, json_extract(e.data, '$.durationMs') AS duration,
              json_extract(e.data, '$.laneWaitMs') AS waited, COALESCE(json_extract(e.data, '$.cached'), json_extract(e.data, '$.seeded')) AS reused,
              json_extract(e.data, '$.cancelled') AS cancelled
       FROM run_events e JOIN runs r ON r.id = e.run_id WHERE e.type IN ('step.completed', 'step.failed')`,
    )
    .iterate() as IterableIterator<unknown>;

  const byWorkflow = new Map<string, Map<string, StepSpend & { timed: number }>>();
  const nodes = new Map(workflows.map((w) => [w.id, new Map((JSON.parse(w.graph) as { nodes: { id: string; name: string; type: string }[] }).nodes.map((n) => [n.id, n]))]));
  for (const raw of rows) {
    const row = raw as Row;
    // A step since deleted from the workflow has no name to show; the trigger does no work.
    const node = nodes.get(row.workflow_id)?.get(row.node_id);
    if (!node || node.type === "trigger" || row.reused) continue;
    const steps = byWorkflow.get(row.workflow_id) ?? new Map();
    byWorkflow.set(row.workflow_id, steps);
    const s = steps.get(node.id) ?? { id: node.id, name: node.name, type: node.type, runs: 0, failures: 0, averageMs: null, totalMs: 0, usage: null, timed: 0 };
    steps.set(node.id, s);
    if (row.usage) s.usage = addUsage(s.usage ?? undefined, JSON.parse(row.usage) as Usage);
    if (row.cancelled) continue;
    s.runs++;
    if (row.type === "step.failed") s.failures++;
    if (node.type !== "approval" && row.duration !== null) {
      s.totalMs += Math.max(0, row.duration - (row.waited ?? 0));
      s.timed++;
      s.averageMs = Math.round(s.totalMs / s.timed);
    }
  }

  return workflows
    .filter((w) => counts.has(w.id))
    .map((w) => {
      const steps = [...(byWorkflow.get(w.id)?.values() ?? [])].map(({ timed: _t, ...s }) => s).sort((a, b) => b.totalMs - a.totalMs);
      const usage = steps.reduce<Usage | null>((sum, s) => (s.usage ? addUsage(sum ?? undefined, s.usage) : sum), null);
      return { id: w.id, name: w.name, runs: counts.get(w.id)!.runs, failedRuns: Number(counts.get(w.id)!.failed), usage, steps };
    })
    .sort((a, b) => tokens(b.usage) - tokens(a.usage) || b.runs - a.runs);
}

const tokens = (u: Usage | null) => (u ? u.inputTokens + u.outputTokens : 0);
