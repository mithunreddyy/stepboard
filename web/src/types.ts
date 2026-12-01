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
  kind: "text" | "textarea" | "code" | "number" | "boolean" | "select" | "json" | "branches" | "workflow" | "workflows" | "workflowFile";
  help?: string;
  options?: string[];
  template?: boolean;
  when?: Record<string, string[]>;
  /** Offers suggestions while typing. */
  suggest?: "timezones";
  /** Shown when a saved config lacks the key (what the server assumes then). */
  fallback?: Json;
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

/** An earlier graph, described by how the current one differs from it. */
export interface WorkflowVersion {
  version: number;
  savedAt: string;
  steps: number;
  added: string[];
  removed: string[];
  changed: string[];
  rewired: boolean;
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
export interface AiSettings {
  source: "saved" | "environment";
  baseUrl: string;
  model: string;
  slots: number | null;
  keyTail: string;
}

export interface AiTestResult {
  ok: boolean;
  models: string[];
  chatted?: boolean;
  error?: string;
}

export interface Health {
  ok: boolean;
  ai: { provider: string; defaultModel: string; composerModel: string; reachable: boolean; models: string[] };
  activeRuns: number;
  /** True when the server found a TeX engine, so report PDFs can be compiled. */
  pdf?: boolean;
}

export type { Block, Report, Section, StepRow } from "../../server/src/report/model.ts";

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

/** A stored secret as the API lists it: never the value. */
export interface SecretSummary {
  name: string;
  updatedAt: string;
}

/** GET /api/workflows/:id/trigger. */
export interface TriggerStatus {
  kind: string;
  lastCheckedAt: string | null;
  lastFiredAt: string | null;
  lastError: string | null;
  detail: JsonObject;
}

/** A Files library entry as GET /api/files lists it. */
export interface FileSummary {
  name: string;
  type: "pdf" | "text" | "markdown" | "csv" | "json";
  originalName: string;
  size: number;
  /** SHA-256 of the text steps read. */
  version: string;
  /** True when the text was corrected by hand. */
  edited: boolean;
  createdAt: string;
  updatedAt: string;
  usedBy: { id: string; name: string }[];
}

/** GET /api/files/:name: the text, and the first rows (CSV) or value (JSON). */
export interface FileDetail extends FileSummary {
  text: string;
  preview: Json | null;
}

/** What a workflow remembers between runs (Remember values and Only new items counts). */
export interface WorkflowMemory {
  memory: { key: string; value: Json; updatedAt: string }[];
  seen: { stepId: string; count: number }[];
}
