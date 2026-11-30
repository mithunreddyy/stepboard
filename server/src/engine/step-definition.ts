/**
 * Contract every step type implements. The engine knows nothing about specific steps; it only
 * talks to definitions through this interface, so adding a step type never touches the scheduler.
 */
import type { AiProvider } from "../ai/provider.ts";
import type { FrozenFile, Issue, Json, JsonObject, StepNode } from "./types.ts";

/** Describes one config field so the board can render a form without per-step UI code. */
export interface ConfigField {
  key: string;
  label: string;
  kind: "text" | "textarea" | "code" | "number" | "boolean" | "select" | "json" | "branches" | "workflow" | "workflows" | "workflowFile";
  help?: string;
  options?: string[];
  /** Hint that the field usually holds a `{{ }}` template. */
  template?: boolean;
  /** Shown only while another field holds one of these values, e.g. `{ kind: ["folder"] }`. */
  when?: Record<string, string[]>;
  /** Offers suggestions while typing (a list the browser supplies). */
  suggest?: "timezones";
  /** Shown (and meant) when a saved config lacks the key; differs from `defaults` for new steps. */
  fallback?: Json;
}

/** A workflow's memory as seen by a running step (bound to that workflow). */
export interface StepMemory {
  /** The current stored value (not the run-start snapshot templates see). */
  read(key: string): Json | undefined;
  write(key: string, value: Json): void;
  /** Which of these identity hashes the given step has already passed on. */
  known(stepId: string, hashes: string[]): Set<string>;
}

/** Outcome of a human decision on an approval step. */
export interface ApprovalDecision {
  decision: "approve" | "reject";
  comment: string;
}

/** Services the engine hands to a running step. */
export interface StepContext {
  runId: string;
  node: StepNode;
  /** 1-based attempt number (increments on retries). */
  attempt: number;
  /** Aborted when the run is cancelled or the step times out. Long operations must honour it. */
  signal: AbortSignal;
  /** Appends a line to the step's log in the run journal. */
  log(message: string): void;
  /** The configured local AI provider. */
  ai: AiProvider;
  /** Starts a child run of another workflow and resolves with its output (used by `map`). */
  runChild(workflowId: string, input: Json): Promise<Json>;
  /** Starts a child run of another workflow without waiting for it; returns its run id. */
  startChild(workflowId: string, input: Json): string;
  /** The workflow's memory (Remember and Only new items). */
  memory: StepMemory;
  /** The workflow's linked files, as this run froze them. */
  files: Record<string, FrozenFile>;
  /** Parks this branch until a human decides; frees the concurrency slot while waiting. */
  waitForApproval(message: string, details: Json): Promise<ApprovalDecision>;
}

/** What a step returns. `handles` picks branches; omitted = every outgoing edge is live. */
export interface StepResult {
  output: Json;
  handles?: string[];
}

/** A step type. */
export interface StepDefinition {
  type: string;
  label: string;
  category: "Trigger" | "Data" | "Logic" | "AI" | "Integration" | "Human" | "Flow";
  description: string;
  fields: ConfigField[];
  /** Config keys that must not be template-resolved (e.g. code source). */
  rawKeys?: string[];
  /** Default config for a freshly dropped step. */
  defaults(): JsonObject;
  /** Named branch handles for this node, or null for a single default output. */
  handles(node: StepNode): string[] | null;
  /** Whether results may be memoised. Called with the node so configs can opt in/out. */
  cacheable(node: StepNode): boolean;
  /** Calls a model; a run-level model fills its `model` config when that is blank. */
  usesModel?: boolean;
  /** Whether retry/onError policies apply. */
  retryable: boolean;
  /** Static weight (ms) used by the critical-path ranker before real timings exist. */
  baseWeightMs: number;
  /** The fields this step's output always has, or null when the shape depends on what it runs. */
  outputFields?(node: StepNode): string[] | null;
  /** The fields of its output's `data`, when a schema fixes them; null when unknown. */
  dataFields?(node: StepNode): string[] | null;
  /** Extra static checks for this step type, shown on the board. */
  validate?(node: StepNode): Issue[];
  /** Mixed into the cache key, for inputs that are not in the resolved config (a file's version). */
  cacheExtra?(config: JsonObject, files: Record<string, FrozenFile>): Json;
  /** Executes the step with its already-resolved config. */
  run(config: JsonObject, ctx: StepContext): Promise<StepResult>;
}

/** Lookup table of step definitions by type. */
export type StepRegistry = ReadonlyMap<string, StepDefinition>;
