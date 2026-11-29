/**
 * Client-side types. Graph and event shapes are imported (type-only) from the server so the
 * two sides cannot drift apart; API response shapes are declared here.
 */
export type { Edge, Issue, Json, JsonObject, RunEvent, RunStatus, StepNode, StepStatus, Workflow, WorkflowGraph } from "../../server/src/engine/types.ts";
import type { Json, JsonObject, RunEvent, RunStatus, Workflow, WorkflowGraph, Issue } from "../../server/src/engine/types.ts";

/** Form field description from the step catalogue. */
export interface CatalogField {
  key: string;
  label: string;
  kind: "text" | "textarea" | "code" | "number" | "boolean" | "select" | "json" | "branches" | "workflow";
  help?: string;
  options?: string[];
  template?: boolean;
}

/** One entry of GET /api/steps. */
export interface CatalogStep {
  type: string;
  label: string;
  category: string;
  description: string;
  fields: CatalogField[];
  defaults: JsonObject;
  retryable: boolean;
  staticHandles: string[] | null;
  dynamicHandles: boolean;
}

/** Row of GET /api/workflows. */
export interface WorkflowSummary extends Omit<Workflow, "graph"> {
  steps: number;
  trigger: JsonObject | null;
}

/** Workflow as returned by GET/PUT, with validation issues. */
export interface WorkflowDetail extends Workflow {
  issues: Issue[];
}

/** Run summary (history rows and SSE `run` messages). */
export interface RunSummary {
  id: string;
  workflowId: string;
  workflowVersion: number;
  status: RunStatus;
  trigger: string;
  input: Json;
  output: Json;
  error: string | null;
  parentRunId: string | null;
  forkedFrom: { runId: string; nodeId: string } | null;
  useCache: boolean;
  /** Model chosen for AI steps when the run started; null = the server default. */
  model: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/** Run detail with its journal. */
export interface RunDetail extends RunSummary {
  graph: WorkflowGraph;
  events: RunEvent[];
}

/** Approval inbox row. */
export interface Approval {
  runId: string;
  nodeId: string;
  workflowId: string;
  workflowName: string;
  message: string;
  details: Json;
  status: "pending" | "decided" | "cancelled";
  decision: "approve" | "reject" | null;
  comment: string | null;
  createdAt: string;
}

/** GET /api/workflows/:id/insights. */
export interface Insights {
  steps: { id: string; weightMs: number; learned: boolean; samples: number; rank: number }[];
  criticalPath: string[];
  estimatedMs: number;
  cache: { entries: number; hits: number };
}

/** GET /api/health. */
export interface Health {
  ok: boolean;
  ai: { provider: string; defaultModel: string; composerModel: string; reachable: boolean; models: string[] };
  activeRuns: number;
}

/** POST /api/compose. */
export interface ComposeResult {
  name: string;
  description: string;
  graph: WorkflowGraph;
  attempts: { round: number; errors: string[] }[];
  issues: Issue[];
  model: string;
  /** True when the draft was test-run on its sample input (live GETs, real model) and passed. */
  tested: boolean;
  workflow?: Workflow;
}
