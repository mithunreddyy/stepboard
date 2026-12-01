/**
 * The run report: one model built from a run and its journal, so the report page and every
 * download (LaTeX, Markdown, CSV, JSON) say the same thing. Values are laid out by their shape,
 * never reinterpreted.
 */
import type { Json, RunEvent, RunStatus, WorkflowGraph } from "../engine/types.ts";
import { callUsage, formatCost, formatTokens, shortTokens, totalUsage, usageOf } from "../engine/usage.ts";

/**
 * The run fields a report reads. Declared here rather than imported from the database layer so
 * the web client can share these types without pulling in node:sqlite.
 */
export interface ReportRun {
  id: string;
  workflowId: string;
  graph: WorkflowGraph;
  status: RunStatus;
  trigger: string;
  input: Json;
  output: Json;
  error: string | null;
  forkedFrom: { runId: string; nodeId: string } | null;
  model: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type TableBlock = { kind: "table"; columns: string[]; rows: string[][]; total: number };
export type Block =
  | { kind: "text"; paragraphs: string[] }
  | TableBlock
  | { kind: "fields"; rows: [string, string][] }
  | { kind: "list"; items: string[] }
  | { kind: "code"; text: string }
  | { kind: "empty"; text: string };
export interface Section {
  heading: string;
  blocks: Block[];
}
export interface StepRow {
  id: string;
  name: string;
  type: string;
  status: "done" | "failed" | "skipped" | "waiting" | "running" | "pending";
  durationMs: number | null;
  reused: "cache" | "earlier run" | null;
  /** Tokens this step (and its child runs) used, when reported. */
  ai?: string | null;
  error: string | null;
}
export interface Report {
  title: string;
  workflowId: string;
  runId: string;
  status: string;
  finished: boolean;
  meta: [string, string][];
  /** Files the run read, with their version hashes. */
  files: { name: string; hash: string }[];
  result: Section[];
  input: Section[];
  steps: StepRow[];
  errors: string[];
}

const MAX_COLUMNS = 12;
const MAX_ROWS = 500;
/** Code lines longer than this are wrapped, so they stay inside a printed page. */
const CODE_WIDTH = 100;
const FINISHED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

type Scalar = string | number | boolean | null;
const isScalar = (v: unknown): v is Scalar => v === null || ["string", "number", "boolean"].includes(typeof v);
const isObject = (v: unknown): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);
const isFlat = (v: unknown): v is Record<string, Scalar> => isObject(v) && Object.values(v).every(isScalar);

/** Column names of an array that can be shown as a table, or null when it can't. */
function tableColumns(v: unknown): string[] | null {
  if (!Array.isArray(v) || !v.length || !v.every(isFlat)) return null;
  const cols: string[] = [];
  for (const row of v) for (const k of Object.keys(row)) if (!cols.includes(k)) cols.push(k);
  return cols.length <= MAX_COLUMNS ? cols : null;
}

/** How a single value reads in a cell or a field. */
export function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  return typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
}

function table(v: Record<string, Scalar>[], columns: string[], maxRows = MAX_ROWS): TableBlock {
  return { kind: "table", columns, rows: v.slice(0, maxRows).map((row) => columns.map((c) => cell(row[c]))), total: v.length };
}

/** Pretty JSON with over-long lines broken, for values no simpler block fits. */
function code(value: Json): Block {
  const lines = JSON.stringify(value, null, 2).split("\n");
  const wrapped = lines.flatMap((l) => (l.length <= CODE_WIDTH ? [l] : (l.match(new RegExp(`.{1,${CODE_WIDTH}}`, "g")) ?? [l])));
  return { kind: "code", text: wrapped.join("\n") };
}

/** The sections that show `value` under `heading`; a value holding one table gets its own section. */
export function blocksFor(value: Json | undefined, heading: string, emptyText = "No output", maxRows = MAX_ROWS): Section[] {
  const one = (b: Block): Section[] => [{ heading, blocks: [b] }];
  if (value === null || value === undefined) return one({ kind: "empty", text: emptyText });
  if (typeof value === "string") {
    const paragraphs = value.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    return one(paragraphs.length ? { kind: "text", paragraphs } : { kind: "empty", text: emptyText });
  }
  if (isScalar(value)) return one({ kind: "text", paragraphs: [String(value)] });
  if (Array.isArray(value)) {
    if (!value.length) return one({ kind: "empty", text: "An empty list" });
    if (value.every(isScalar)) return one({ kind: "list", items: value.map(cell) });
    const cols = tableColumns(value);
    return one(cols ? table(value as Record<string, Scalar>[], cols, maxRows) : code(value));
  }
  const entries = Object.entries(value);
  if (!entries.length) return one({ kind: "empty", text: emptyText });
  if (isFlat(value)) return one({ kind: "fields", rows: entries.map(([k, v]) => [k, cell(v)]) });
  const nested = entries.filter(([, v]) => !isScalar(v));
  const [key, inner] = nested[0]!;
  const cols = nested.length === 1 ? tableColumns(inner) : null;
  if (!cols) return one(code(value));
  const scalars = entries.filter(([, v]) => isScalar(v));
  const head: Section[] = scalars.length ? [{ heading, blocks: [{ kind: "fields", rows: scalars.map(([k, v]) => [k, cell(v)]) }] }] : [];
  return [...head, { heading: key, blocks: [table(inner as Record<string, Scalar>[], cols, maxRows)] }];
}

/** 240 ms, 3.4 s, 2 min 5 s. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** UTC, because the report is a file people pass around and must not depend on a reader's zone. */
function stamp(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

/** One row per step, in graph order, from that step's journal events. */
function stepRows(run: ReportRun, events: RunEvent[]): StepRow[] {
  return run.graph.nodes.map((n) => {
    const mine = events.filter((e) => e.nodeId === n.id);
    const last = (type: string) => mine.filter((e) => e.type === type).at(-1);
    const started = mine.find((e) => e.type === "step.started");
    const completed = last("step.completed");
    const failed = last("step.failed");
    const waiting = last("step.waiting");
    const end = completed ?? failed;
    const data = (end?.data ?? {}) as Record<string, unknown>;
    const status: StepRow["status"] = failed ? "failed" : completed ? "done" : last("step.skipped") ? "skipped" : waiting && !last("step.resumed") ? "waiting" : started ? "running" : "pending";
    return {
      id: n.id,
      name: n.name,
      type: n.type,
      status,
      durationMs: started && end ? Date.parse(end.ts) - Date.parse(started.ts) : null,
      reused: data.cached ? "cache" : data.seeded ? "earlier run" : null,
      // A step that stopped early may not have seen all its child runs finish.
      ai: totalUsage(end ? [end] : []) ? `${run.status !== "succeeded" && data.childUsage ? "at least " : ""}${shortTokens(usageOf(end)!)}` : null,
      error: failed ? cell((failed.data as Record<string, unknown> | undefined)?.error) || "Failed" : null,
    };
  });
}

export function buildReport(run: ReportRun, events: RunEvent[], workflowName: string, opts: { maxRows?: number; childEvents?: RunEvent[] } = {}): Report {
  const finished = FINISHED.has(run.status);
  const meta: [string, string][] = [
    ["Workflow", workflowName],
    ["Run", run.id],
    ["Status", run.status],
    ["Started by", run.trigger],
    ["Started", stamp(run.startedAt)],
  ];
  if (run.finishedAt) meta.push(["Finished", stamp(run.finishedAt)], ["Duration", formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt))]);
  meta.push(["AI model", run.model ?? "server default"]);
  // With the child runs' journals the total is complete, however the parent ended.
  const spent = opts.childEvents ? callUsage([...events, ...opts.childEvents]) : totalUsage(events);
  if (spent) {
    meta.push(["AI usage", formatTokens(spent)]);
    const cost = formatCost(spent);
    if (cost) meta.push(["AI cost reported by the service", cost]);
  }
  if (run.forkedFrom) meta.push(["Re-run of", `${run.forkedFrom.runId}, from step ${run.forkedFrom.nodeId}`]);
  const read = events.find((e) => e.type === "run.started")?.data?.files;
  const files = Array.isArray(read) ? read.flatMap((f) => (f && typeof f === "object" && !Array.isArray(f) && typeof f.name === "string" && typeof f.hash === "string" ? [{ name: f.name, hash: f.hash }] : [])) : [];
  if (files.length) meta.push(["Files", files.map((f) => `${f.name} (${f.hash.slice(0, 12)})`).join(", ")]);
  return {
    files,
    title: workflowName,
    workflowId: run.workflowId,
    runId: run.id,
    status: run.status,
    finished,
    meta,
    result: finished ? blocksFor(run.output, "Result", "No output", opts.maxRows) : [{ heading: "Result", blocks: [{ kind: "empty", text: "This run is still going; the report fills in when it ends." }] }],
    input: blocksFor(run.input, "Input", "No input"),
    steps: stepRows(run, events),
    errors: run.error ? [run.error] : [],
  };
}

/** The table offered as CSV: the first one in the result. */
export function firstTable(r: Report): TableBlock | null {
  for (const s of r.result) for (const b of s.blocks) if (b.kind === "table") return b;
  return null;
}
