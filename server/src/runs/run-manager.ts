/**
 * Run manager: owns the lifecycle of every run around the pure executor.
 *
 * Responsibilities:
 *  - Event sourcing: every engine event gets a sequence number, is written to the journal
 *    *before* it is broadcast, and drives the run's status (running / waiting / terminal).
 *  - Live updates: a tiny pub/sub bus that the SSE endpoint subscribes to.
 *  - Learning: real step durations feed the EWMA stats the scheduler ranks with.
 *  - Human approvals: parks branches, resolves them on the first decision.
 *  - Smart fork: re-run a past run from a chosen step against the *current* graph, seeding every
 *    step that is unaffected (not the chosen step, not edited since, not downstream of either).
 *  - Recovery: on boot, runs that were waiting for a human are rebuilt from their journal and
 *    resume waiting; runs that were mid-flight are marked `interrupted` (their in-flight side
 *    effects cannot be confirmed, so they are not replayed automatically).
 *  - Child runs for `map` fan-out.
 */
import { totalUsage, type Usage, callUsage } from "../engine/usage.ts";
import { Budget } from "../engine/budget.ts";
import { randomUUID } from "node:crypto";
import type { AiProvider } from "../ai/provider.ts";
import type { CachedResult } from "../engine/cache.ts";
import { RunExecutor, type RunOutcome } from "../engine/executor.ts";
import { criticalPath, descendants, indexGraph, upwardRanks } from "../engine/graph.ts";
import type { ApprovalDecision, StepMemory, StepRegistry } from "../engine/step-definition.ts";
import type { EngineEvent, Json, RunEvent, RunStatus, StepNode, WorkflowGraph } from "../engine/types.ts";
import { redact, unredact } from "../engine/redact.ts";
import { seenToCommit } from "../steps/memory.ts";
import type { FileRepo } from "../files/repo.ts";
import type { ModelLane } from "../engine/lane.ts";
import type { ApprovalRepo, MemoryRepo, RunRecord, RunRepo, SecretRepo, SeenRepo, SqliteStepCache, StatsRepo, WorkflowRepo } from "../db/repositories.ts";
import { ConflictError, NotFoundError } from "../db/repositories.ts";
import { SKIPPABLE_TRIGGERS } from "../triggers/failure.ts";

/** An automatic start refused because the workflow says to skip while a run is going. */
export class SkippedError extends Error {
  status = 409;
  constructor() {
    super("Skipped: a run of this workflow was still going");
  }
}

/** Deepest allowed chain of map child runs. */
const MAX_MAP_DEPTH = 5;

/** Messages published on the live bus. */
export type BusMessage = { kind: "event"; event: RunEvent } | { kind: "run"; run: Omit<RunRecord, "graph"> };

/** Everything the manager depends on. */
export interface RunManagerDeps {
  workflows: WorkflowRepo;
  runs: RunRepo;
  approvals: ApprovalRepo;
  stats: StatsRepo;
  cache: SqliteStepCache;
  registry: StepRegistry;
  ai: AiProvider;
  secrets?: SecretRepo;
  memory?: MemoryRepo;
  seen?: SeenRepo;
  files?: FileRepo;
  /** Shared queue for model calls across all runs. */
  lane?: ModelLane;
  concurrency?: number;
  stepTimeoutMs?: number;
}

/** Options for starting a run. */
export interface StartOptions {
  workflowId: string;
  input?: Json;
  trigger?: string;
  useCache?: boolean;
  /** Model for AI steps that don't name one; inherited by map child runs. */
  model?: string | null;
  parentRunId?: string | null;
  /** Internal: used by fork and recovery. */
  graph?: WorkflowGraph;
  seed?: Map<string, CachedResult>;
  forkedFrom?: { runId: string; nodeId: string } | null;
  existingRunId?: string;
  /** Lane priority added to this run's ranks (a Map child gets its parent's Map step rank). */
  priorityBase?: number;
  /** The token budget of the run that started this one. */
  budget?: Budget;
}

/** A run in progress. */
interface ActiveRun {
  executor: RunExecutor;
  done: Promise<RunOutcome>;
  waiting: number;
}

/** Coordinates runs; one instance per server. */
export class RunManager {
  /** When each workflow last had an automatic start skipped (kept in memory only). */
  private skipped = new Map<string, string>();

  /** When an automatic start of this workflow was last skipped, or null. */
  lastSkipped(workflowId: string): string | null {
    return this.skipped.get(workflowId) ?? null;
  }

  private deps: RunManagerDeps;
  private active = new Map<string, ActiveRun>();
  private seqs = new Map<string, number>();
  private listeners = new Set<(m: BusMessage) => void>();
  private resolvers = new Map<string, (d: ApprovalDecision) => void>();

  /** Stores dependencies. Call `recover()` once after construction. */
  constructor(deps: RunManagerDeps) {
    this.deps = deps;
  }

  /** Subscribes to live messages; returns the unsubscribe function. */
  subscribe(fn: (m: BusMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Broadcasts to every subscriber, isolating subscriber failures. */
  private publish(m: BusMessage): void {
    for (const fn of this.listeners) {
      try {
        fn(m);
      } catch {
        /* a broken SSE client must not break the run */
      }
    }
  }

  /** Persists a status change and announces it. */
  /** Current secret values; read per call so a secret edited mid-session takes effect. */
  private secrets(): Record<string, string> {
    return this.deps.secrets?.all() ?? {};
  }

  private setStatus(runId: string, status: RunStatus, result?: { output?: Json; error?: string | null }): void {
    const s = this.secrets();
    const safe = result && { ...result, ...(result.output !== undefined ? { output: redact(result.output, s) } : {}), ...(typeof result.error === "string" ? { error: redact(result.error, s) } : {}) };
    this.deps.runs.setStatus(runId, status, safe);
    const run = this.deps.runs.get(runId);
    if (run) {
      const { graph: _g, ...summary } = run;
      this.publish({ kind: "run", run: summary });
    }
  }

  /** The workflow's memory for a running step; null when the manager has no memory store. */
  private memoryFor(workflowId: string): StepMemory | undefined {
    const { memory, seen } = this.deps;
    if (!memory) return undefined;
    // Stored redacted, like the journal: secret values never sit in the memory table or reach the
    // board; steps get the real values back with the secrets current when they read.
    return {
      read: (k) => {
        const v = memory.get(workflowId, k);
        return v === undefined ? undefined : unredact(v, this.secrets());
      },
      write: (k, v) => memory.set(workflowId, k, redact(v, this.secrets())),
      known: (stepId, hashes) => seen?.known(workflowId, stepId, hashes) ?? new Set(),
    };
  }

  /** Learned duration for a node, falling back to its type's base weight. */
  private weightFor(workflowId: string): (n: StepNode) => number {
    const stats = this.deps.stats.forWorkflow(workflowId);
    return (n) => stats.get(n.id)?.ewmaMs ?? this.deps.registry.get(n.type)?.baseWeightMs ?? 10;
  }

  /** Journals one engine event, updates derived state, then broadcasts it. */
  private record(run: RunRecord, e: EngineEvent): void {
    const seq = (this.seqs.get(run.id) ?? 0) + 1;
    this.seqs.set(run.id, seq);
    const event: RunEvent = { ...e, ...(e.data ? { data: redact(e.data, this.secrets()) } : {}), runId: run.id, seq, ts: new Date().toISOString() };
    this.deps.runs.appendEvent(event);
    const active = this.active.get(run.id);
    if (e.type === "run.started") this.setStatus(run.id, "running");
    if (e.type === "step.waiting" && active) {
      active.waiting++;
      this.setStatus(run.id, "waiting");
    }
    if (e.type === "step.resumed" && active) {
      active.waiting = Math.max(0, active.waiting - 1);
      if (!active.waiting) this.setStatus(run.id, "running");
    }
    if (e.type === "step.completed" && e.nodeId && !e.data?.cached && !e.data?.seeded) {
      const node = run.graph.nodes.find((n) => n.id === e.nodeId);
      if (node && node.type !== "approval" && node.type !== "trigger" && typeof e.data?.durationMs === "number") {
        // Time spent waiting for the model lane says nothing about the step itself.
        const laneWait = typeof e.data.laneWaitMs === "number" ? e.data.laneWaitMs : 0;
        this.deps.stats.record(run.workflowId, node.id, Math.max(0, e.data.durationMs - laneWait));
      }
    }
    this.publish({ kind: "event", event });
  }

  /**
   * Starts a run in the background and returns its record immediately.
   * `waitFor(runId)` gives the outcome promise.
   */
  start(opts: StartOptions): RunRecord {
    const wf = this.deps.workflows.get(opts.workflowId);
    if (!wf) throw new NotFoundError(`Workflow ${opts.workflowId} not found`);
    const overlap = wf.graph.nodes.find((n) => n.type === "trigger")?.config.overlap;
    if (!opts.existingRunId && overlap === "skip" && SKIPPABLE_TRIGGERS.includes(opts.trigger ?? "manual") && this.deps.runs.activeCount(wf.id) > 0) {
      this.skipped.set(wf.id, new Date().toISOString());
      throw new SkippedError();
    }
    const graph = opts.graph ?? wf.graph;
    let run: RunRecord;
    if (opts.existingRunId) {
      run = this.deps.runs.get(opts.existingRunId)!;
      this.seqs.set(run.id, this.deps.runs.lastSeq(run.id));
    } else {
      run = this.deps.runs.create({
        id: `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        workflowId: wf.id,
        workflowVersion: wf.version,
        graph,
        trigger: opts.trigger ?? "manual",
        // Stored and broadcast redacted; the executor gets the real values back below.
        input: redact(opts.input ?? {}, this.secrets()),
        parentRunId: opts.parentRunId ?? null,
        forkedFrom: opts.forkedFrom ?? null,
        useCache: opts.useCache !== false,
        model: opts.model || null,
      });
      this.setStatus(run.id, "queued");
    }

    // A resumed run has already spent what its journals say, its children's included.
    const limit = Number(graph.nodes.find((n) => n.type === "trigger")?.config.tokenLimit);
    let budget = opts.budget;
    if (limit > 0) {
      const past = opts.existingRunId ? callUsage([...this.deps.runs.events(run.id), ...this.deps.runs.descendantEvents(run.id)]) : null;
      budget = new Budget(limit, opts.budget, past ? past.inputTokens + past.outputTokens : 0);
    }
    const secrets = this.secrets();
    // A new run (forks included) freezes the current versions; a resumed run reads what it froze.
    const files = this.deps.files && (opts.existingRunId ? this.deps.files.frozen(run.id) : this.deps.files.freeze(run.id, graph.files ?? []));
    const executor = new RunExecutor({
      files,
      runId: run.id,
      graph,
      input: unredact(run.input, secrets),
      registry: this.deps.registry,
      ai: this.deps.ai,
      cache: this.deps.cache,
      useCache: run.useCache,
      // Journaled results were redacted when written; downstream steps need the real values back.
      seed: opts.seed && new Map([...opts.seed].map(([id, r]) => [id, { ...r, output: unredact(r.output, secrets) }])),
      secrets,
      memorySnapshot: this.deps.memory && unredact(this.deps.memory.all(wf.id), secrets),
      memory: this.memoryFor(wf.id),
      model: run.model,
      concurrency: this.deps.concurrency ?? 4,
      stepTimeoutMs: this.deps.stepTimeoutMs,
      weightOf: this.weightFor(wf.id),
      emit: (e) => this.record(run, e),
      lane: this.deps.lane,
      interactive: this.isInteractive(run),
      priorityBase: opts.priorityBase ?? 0,
      budget,
      runChild: (workflowId, input, signal, priorityBase, spent) => this.runChild(run.id, workflowId, input, signal, run.model, priorityBase, spent, budget),
      startChild: (workflowId, input, priorityBase) => {
        this.checkDepth(run.id);
        return this.start({ workflowId, input, trigger: "map", parentRunId: run.id, model: run.model, priorityBase, budget }).id;
      },
      waitForApproval: (nodeId, message, details, signal) => this.waitForApproval(run, nodeId, message, details, signal),
    });
    const entry: ActiveRun = { executor, waiting: 0, done: Promise.resolve(null as never) };
    this.active.set(run.id, entry);
    entry.done = executor.execute().then((outcome) => {
      this.active.delete(run.id);
      this.deps.approvals.cancelRun(run.id);
      if (outcome.status === "succeeded") this.commitSeen(run, graph, wf.id);
      this.setStatus(run.id, outcome.status, { output: outcome.output, error: outcome.error ?? null });
      const s = this.secrets();
      return { ...outcome, output: redact(outcome.output, s), ...(outcome.error ? { error: redact(outcome.error, s) } : {}) };
    });
    return this.deps.runs.get(run.id)!;
  }

  /** Records what Only new items steps passed on, now that the run has succeeded. */
  private commitSeen(run: RunRecord, graph: WorkflowGraph, workflowId: string): void {
    const seen = this.deps.seen;
    if (!seen || !graph.nodes.some((n) => n.type === "only_new")) return;
    try {
      const s = this.secrets();
      // The journal is redacted; identities must be hashed from the real values the step saw.
      const events = this.deps.runs.events(run.id).map((e) => (e.data ? { ...e, data: unredact(e.data, s) as typeof e.data } : e));
      for (const { stepId, hashes } of seenToCommit(graph, events)) seen.commit(workflowId, stepId, hashes);
    } catch (err) {
      console.error(`Could not record seen items for run ${run.id}:`, err);
    }
  }

  /** Resolves with the outcome of an active run (or the stored result of a finished one). */
  async waitFor(runId: string): Promise<RunOutcome> {
    const a = this.active.get(runId);
    if (a) return a.done;
    const r = this.deps.runs.get(runId);
    if (!r) throw new NotFoundError(`Run ${runId} not found`);
    return { status: r.status === "succeeded" ? "succeeded" : r.status === "cancelled" ? "cancelled" : "failed", output: r.output, error: r.error ?? undefined };
  }

  /** Cancels an active run (no-op for finished runs). */
  cancel(runId: string): void {
    const a = this.active.get(runId);
    if (!a) throw new ConflictError("Run is not active");
    a.executor.cancel();
  }

  /** Starts a child run for `map` and propagates cancellation; rejects if the child does not succeed. */
  private async runChild(parentRunId: string, workflowId: string, input: Json, signal: AbortSignal, model: string | null, priorityBase = 0, spent?: (usage: Usage) => void, budget?: Budget): Promise<Json> {
    // A listener added to an aborted signal never fires, so a child started now could not be cancelled.
    if (signal.aborted) throw signal.reason;
    this.checkDepth(parentRunId);
    const child = this.start({ workflowId, input, trigger: "map", parentRunId, model, priorityBase, budget });
    /** Cancels the child when the parent is aborted. */
    const onAbort = () => this.active.get(child.id)?.executor.cancel();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const out = await this.waitFor(child.id);
      // Counted before any failure is raised: a failed child still spent its tokens.
      const usage = totalUsage(this.deps.runs.events(child.id));
      if (usage) spent?.(usage);
      if (out.status !== "succeeded") throw new Error(`Child run ${child.id} ${out.status}: ${out.error ?? ""}`);
      return out.output;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** A person is waiting for runs started by hand or re-run from a step, and for their Map children. */
  private isInteractive(run: RunRecord): boolean {
    let root: { trigger: string; parentRunId: string | null } | undefined = run;
    for (let i = 0; i < 20 && root?.parentRunId; i++) root = this.deps.runs.get(root.parentRunId) ?? undefined;
    return root?.trigger === "manual" || root?.trigger === "fork" || root?.trigger === "check";
  }

  /** Workflows can map into each other (A maps B maps A); cap the nesting instead of recursing forever. */
  private checkDepth(parentRunId: string): void {
    let depth = 0;
    for (let id: string | null = parentRunId; id; id = this.deps.runs.get(id)?.parentRunId ?? null) depth++;
    if (depth >= MAX_MAP_DEPTH) throw new Error(`Map steps are nested ${depth} levels deep; the limit is ${MAX_MAP_DEPTH}. Check for workflows that map into each other.`);
  }

  /** Opens an approval request and returns a promise settled by `decide` (or rejected on abort). */
  private waitForApproval(run: RunRecord, nodeId: string, message: string, details: Json, signal: AbortSignal): Promise<ApprovalDecision> {
    const s = this.secrets();
    this.deps.approvals.open({ runId: run.id, nodeId, workflowId: run.workflowId, message: redact(message, s), details: redact(details, s) });
    const key = `${run.id}:${nodeId}`;
    return new Promise((resolve, reject) => {
      this.resolvers.set(key, resolve);
      signal.addEventListener(
        "abort",
        () => {
          this.resolvers.delete(key);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }

  /** Applies a human decision. The first decision wins; later ones get a 409. */
  decide(runId: string, nodeId: string, decision: "approve" | "reject", comment = ""): void {
    const key = `${runId}:${nodeId}`;
    const resolve = this.resolvers.get(key);
    if (!resolve) throw new ConflictError("This approval is not pending");
    if (!this.deps.approvals.decide(runId, nodeId, decision, comment)) throw new ConflictError("This approval was already decided");
    this.resolvers.delete(key);
    resolve({ decision, comment });
  }

  /** Rebuilds the completed-step results of a run from its journal. */
  private seedFromJournal(runId: string): Map<string, CachedResult> {
    const seed = new Map<string, CachedResult>();
    for (const e of this.deps.runs.events(runId)) {
      if (e.type !== "step.completed" || !e.nodeId) continue;
      const handles = e.data?.handles;
      seed.set(e.nodeId, { output: (e.data?.output ?? null) as Json, ...(Array.isArray(handles) ? { handles: handles as string[] } : {}) });
    }
    return seed;
  }

  /**
   * Smart fork: re-runs `sourceRunId` from `nodeId` using the workflow's *current* graph.
   * Dirty = the chosen step + steps whose type/config changed since the source run + new steps.
   * Every step that is neither dirty nor downstream of a dirty step is seeded from the journal.
   */
  fork(sourceRunId: string, nodeId: string, opts: { input?: Json; useCache?: boolean; model?: string | null } = {}): RunRecord & { seededSteps: string[] } {
    const source = this.deps.runs.get(sourceRunId);
    if (!source) throw new NotFoundError(`Run ${sourceRunId} not found`);
    const wf = this.deps.workflows.get(source.workflowId);
    if (!wf) throw new NotFoundError("Workflow no longer exists");
    const graph = wf.graph;
    if (!graph.nodes.some((n) => n.id === nodeId)) throw new NotFoundError(`Step ${nodeId} is not in the current workflow`);

    const index = indexGraph(graph);
    const oldNodes = new Map(source.graph.nodes.map((n) => [n.id, n]));
    const dirty = new Set<string>([nodeId]);
    for (const n of graph.nodes) {
      const old = oldNodes.get(n.id);
      if (!old || old.type !== n.type || JSON.stringify(old.config) !== JSON.stringify(n.config)) dirty.add(n.id);
    }
    // Edge changes alter what flows where: mark targets of added/removed edges dirty too.
    const key = (e: { source: string; target: string; sourceHandle?: string | null }) => `${e.source}>${e.target}:${e.sourceHandle ?? ""}`;
    const oldEdges = new Set(source.graph.edges.map(key));
    const newEdges = new Set(graph.edges.map(key));
    for (const e of graph.edges) if (!oldEdges.has(key(e))) dirty.add(e.target);
    for (const e of source.graph.edges) if (!newEdges.has(key(e)) && index.nodes.has(e.target)) dirty.add(e.target);

    const affected = new Set(dirty);
    for (const d of dirty) for (const x of descendants(index, d)) affected.add(x);
    const journal = this.seedFromJournal(sourceRunId);
    const seed = new Map<string, CachedResult>();
    for (const [id, r] of journal) if (!affected.has(id) && index.nodes.has(id)) seed.set(id, r);
    const inputChanged = opts.input !== undefined && JSON.stringify(opts.input) !== JSON.stringify(source.input);
    const run = this.start({
      workflowId: wf.id,
      input: opts.input ?? source.input,
      trigger: "fork",
      useCache: opts.useCache,
      model: opts.model === undefined ? source.model : opts.model,
      graph,
      seed: inputChanged ? new Map() : seed,
      forkedFrom: { runId: sourceRunId, nodeId },
    });
    return { ...run, seededSteps: inputChanged ? [] : [...seed.keys()] };
  }

  /**
   * Crash recovery, run once at boot. Waiting runs resume (same run id, journal continues);
   * running/queued runs are marked interrupted.
   */
  recover(): { resumed: string[]; interrupted: string[] } {
    const resumed: string[] = [];
    const interrupted: string[] = [];
    for (const run of this.deps.runs.listByStatus(["queued", "running"])) {
      this.deps.runs.setStatus(run.id, "interrupted", { error: "Server stopped while this run was executing" });
      interrupted.push(run.id);
    }
    for (const run of this.deps.runs.listByStatus(["waiting"])) {
      if (!this.deps.workflows.get(run.workflowId)) continue;
      const seed = this.seedFromJournal(run.id);
      seed.delete(run.graph.nodes.find((n) => n.type === "trigger")?.id ?? "");
      this.start({ workflowId: run.workflowId, graph: run.graph, seed, existingRunId: run.id });
      resumed.push(run.id);
    }
    return { resumed, interrupted };
  }

  /** Scheduling insights for the board: learned weights, ranks, critical path, cache stats. */
  insights(workflowId: string) {
    const wf = this.deps.workflows.get(workflowId);
    if (!wf) throw new NotFoundError(`Workflow ${workflowId} not found`);
    const stats = this.deps.stats.forWorkflow(workflowId);
    const index = indexGraph(wf.graph);
    const weight = this.weightFor(workflowId);
    const ranks = upwardRanks(index, weight);
    return {
      steps: wf.graph.nodes.map((n) => ({ id: n.id, weightMs: Math.round(weight(n)), learned: stats.has(n.id), samples: stats.get(n.id)?.samples ?? 0, rank: Math.round(ranks.get(n.id) ?? 0) })),
      criticalPath: criticalPath(index, ranks),
      estimatedMs: Math.round(Math.max(0, ...ranks.values())),
      cache: this.deps.cache.stats(),
    };
  }

  /** Number of runs currently executing or waiting. */
  get activeCount(): number {
    return this.active.size;
  }

  /** Cancels everything (used on shutdown). Waiting runs are left `waiting` so they recover. */
  async shutdown(): Promise<void> {
    for (const [id, a] of this.active) {
      if (a.waiting) continue;
      a.executor.cancel();
      this.deps.runs.setStatus(id, "interrupted", { error: "Server shut down" });
    }
  }
}
