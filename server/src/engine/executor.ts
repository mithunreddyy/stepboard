/**
 * The run executor: StepBoard's scheduling core.
 *
 * Execution model:
 *  - Token-based dead-path elimination. When a step finishes, each outgoing edge receives a
 *    `live` token (the edge's branch was chosen) or a `dead` token (it was not). A step becomes
 *    ready once *every* incoming edge holds a token and at least one is live. If every incoming
 *    token is dead, the step is skipped and dead tokens propagate on, so joins after branches
 *    (the "diamond") wait for the taken arm and never deadlock on the skipped one.
 *  - Critical-path priority. Ready steps sit in a max-heap ordered by upward rank (the heaviest
 *    remaining path to a sink, using learned EWMA durations). With a bounded concurrency budget
 *    the slow chain starts first, which shortens total run time compared with FIFO order.
 *  - Memoisation. Pure steps are looked up by content hash before running (see cache.ts).
 *  - Seeding. A fork or recovery passes known results for some steps; those complete instantly
 *    with their recorded output and branch choice, so tokens flow exactly as they did originally.
 *  - Retries with exponential backoff + jitter, per-step timeouts, and `onError: continue`.
 *  - Human waits release their concurrency slot, so a pending approval never blocks other branches.
 */
import { lanedProvider } from "../ai/laned.ts";
import { budgeted, type Budget } from "./budget.ts";
import type { AiProvider } from "../ai/provider.ts";
import type { ModelLane } from "./lane.ts";
import { cacheKey, type CachedResult, type StepCache } from "./cache.ts";
import type { StepError } from "./step-error.ts";
import { addUsage, oneCall, type Usage } from "./usage.ts";
import { indexGraph, liveWeight, upwardRanks, validateGraph, type GraphIndex } from "./graph.ts";
import { MaxHeap } from "./heap.ts";
import { containsSecret } from "./redact.ts";
import type { ApprovalDecision, StepContext, StepDefinition, StepMemory, StepRegistry } from "./step-definition.ts";
import { readsMemory, resolveDeep } from "./template.ts";
import type { EngineEvent, FrozenFile, Json, JsonObject, StepNode, StepStatus, WorkflowGraph } from "./types.ts";

/** Inputs to one execution. Everything stateful is injected so the executor stays testable. */
export interface ExecutorOptions {
  runId: string;
  graph: WorkflowGraph;
  input: Json;
  registry: StepRegistry;
  ai: AiProvider;
  emit(event: EngineEvent): void;
  cache?: StepCache;
  /** Model for AI steps whose own `model` is blank (null/undefined = provider default). */
  model?: string | null;
  /** Values readable in templates as `{{ secrets.name }}`. */
  secrets?: Record<string, string>;
  /** The workflow's memory as it was when the run started, readable as `{{ memory.key }}`. */
  memorySnapshot?: Record<string, Json>;
  /** Read/write access for Remember and Only new items; a throwaway store when absent. */
  memory?: StepMemory;
  /** The workflow's linked files as this run froze them, readable as `{{ files.name.text }}`. */
  files?: Record<string, FrozenFile>;
  /** When false, nothing is read from the cache (results are still written). */
  useCache?: boolean;
  /** Learned duration for a step; falls back to the type's base weight. */
  weightOf?(node: StepNode): number;
  /** Max steps executing at once (waiting approvals do not count). */
  concurrency?: number;
  stepTimeoutMs?: number;
  /** Pre-known results (fork / recovery). */
  seed?: ReadonlyMap<string, CachedResult>;
  runChild?(workflowId: string, input: Json, signal: AbortSignal, priorityBase: number, spent?: (usage: Usage) => void): Promise<Json>;
  startChild?(workflowId: string, input: Json, priorityBase: number): string;
  /** AI tokens this run and its child runs may still use. */
  budget?: Budget;
  /** Shared queue for model calls; without it AI steps call the model directly, holding a slot. */
  lane?: ModelLane;
  /** Whether a person is waiting for this run (served first in the lane). Default true. */
  interactive?: boolean;
  /** Added to this run's ranks for lane priority (a Map child gets its parent's urgency). */
  priorityBase?: number;
  waitForApproval?(nodeId: string, message: string, details: Json, signal: AbortSignal): Promise<ApprovalDecision>;
}

/** Final result of an execution. */
export interface RunOutcome {
  status: "succeeded" | "failed" | "cancelled";
  output: Json;
  error?: string;
}

/** Edge token: whether control actually flowed along the edge. */
type Token = "live" | "dead";

/** Marker error for work stopped because the run was cancelled or failed elsewhere. */
class CancelledError extends Error {
  /** Fixed message; callers check the type, never the text. */
  constructor() {
    super("Cancelled");
  }
}

/** Resolves/rejects with `p`, or rejects as soon as `signal` aborts, whichever comes first. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    /** Rejects with the abort reason. */
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Sleep that rejects as soon as the run is cancelled, so retries and delays stop at once. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const p = new Promise<void>((r) => setTimeout(r, ms));
  return signal ? raceAbort(p, signal) : p;
}

/** Normalises a value to plain JSON (drops undefined/functions, converts Dates to strings). */
function toJson(v: unknown): Json {
  return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as Json);
}

/** Retry delay for the given 1-based failed attempt: exponential with ±20% jitter. */
export function backoffDelay(baseMs: number, attempt: number): number {
  const exp = baseMs * 2 ** (attempt - 1);
  return Math.round(exp * (0.8 + Math.random() * 0.4));
}

/** Memory that lives only as long as the executor (tests and previews without a database). */
function scratchMemory(): StepMemory {
  const values = new Map<string, Json>();
  return { read: (k) => values.get(k), write: (k, v) => void values.set(k, v), known: () => new Set() };
}

/** Executes one run of a workflow graph. Create one instance per run. */
export class RunExecutor {
  private opts: ExecutorOptions;
  private index!: GraphIndex;
  private ranks = new Map<string, number>();
  private status = new Map<string, StepStatus>();
  private outputs: Record<string, Json> = {};
  private tokens = new Map<string, Token>();
  private heap: MaxHeap<{ id: string; rank: number; seq: number; instant: boolean }>;
  /** Ready steps whose result is already in the cache. */
  private cachedReady = new Set<string>();
  private launchedAt = new Map<string, number>();
  /** Total time each step has waited for the model lane, and when its current wait began. */
  private laneWait = new Map<string, number>();
  /** What each step's own model calls spent across attempts, and what its child runs reported. */
  private usage = new Map<string, Usage>();
  private childUsage = new Map<string, Usage>();
  private laneWaitingSince = new Map<string, number>();
  private seq = 0;
  private slotHolders = new Set<string>();
  private active = 0;
  private abort = new AbortController();
  private cancelled = false;
  private failure: string | undefined;
  private finish!: () => void;
  private memory: StepMemory;

  /** Prepares the executor; nothing runs until `execute()`. */
  constructor(opts: ExecutorOptions) {
    this.opts = opts;
    this.memory = opts.memory ?? scratchMemory();
    // Cached steps first (instant, they unblock others), then higher rank, then arrival order.
    this.heap = new MaxHeap((a, b) => (a.instant !== b.instant ? a.instant : a.rank > b.rank || (a.rank === b.rank && a.seq < b.seq)));
  }

  /** Read-only view of step statuses (used by tests and the run manager). */
  get stepStatus(): ReadonlyMap<string, StepStatus> {
    return this.status;
  }

  /** Stops the run: in-flight steps are aborted and nothing new starts. */
  cancel(): void {
    this.cancelled = true;
    this.abort.abort(new CancelledError());
  }

  /** Runs the graph to completion and returns the outcome. Never throws. */
  async execute(): Promise<RunOutcome> {
    const { graph, registry, emit } = this.opts;
    const files = this.opts.files;
    emit({ type: "run.started", data: { nodes: graph.nodes.length, ...(files ? { files: Object.values(files).map((f) => ({ name: f.name, hash: f.version })) } : {}) } });
    // A secret deleted since the last save must stop the run, not send an empty token.
    const secretNames = this.opts.secrets ? new Set(Object.keys(this.opts.secrets)) : undefined;
    const errors = validateGraph(graph, registry, secretNames, files ? new Set(Object.keys(files)) : undefined).filter((i) => i.level === "error");
    if (errors.length) return this.end({ status: "failed", output: null, error: errors.map((e) => e.message).join("; ") });

    this.index = indexGraph(graph);
    this.ranks = upwardRanks(this.index, (n) => this.estimate(n));
    for (const n of graph.nodes) this.status.set(n.id, "pending");

    const done = new Promise<void>((r) => (this.finish = r));
    const trigger = graph.nodes.find((n) => n.type === "trigger")!;
    this.complete(trigger, { output: toJson(this.opts.input) }, { durationMs: 0 });
    this.checkDone();
    await done;

    if (this.cancelled) return this.end({ status: "cancelled", output: null, error: "Run was cancelled" });
    if (this.failure) return this.end({ status: "failed", output: null, error: this.failure });
    const out = graph.nodes.find((n) => n.type === "output" && this.status.get(n.id) === "done");
    return this.end({ status: "succeeded", output: out ? this.outputs[out.id]! : null });
  }

  /** Emits the terminal event and returns the outcome. */
  private end(outcome: RunOutcome): RunOutcome {
    this.opts.emit({ type: "run.completed", data: { status: outcome.status, output: outcome.output, error: outcome.error ?? null } });
    return outcome;
  }

  /** Starts ready steps while concurrency allows. */
  private pump(): void {
    const limit = Math.max(1, this.opts.concurrency ?? 4);
    while (!this.abort.signal.aborted && this.slotHolders.size < limit && this.heap.size) {
      const { id } = this.heap.pop()!;
      this.launch(id);
    }
  }

  /** Resolves `execute()` once nothing is running or queued. */
  private checkDone(): void {
    if (this.active === 0 && (this.heap.size === 0 || this.abort.signal.aborted)) this.finish?.();
  }

  /** Runs one step asynchronously and wires its result back into the token flow. */
  private launch(id: string): void {
    const node = this.index.nodes.get(id)!;
    this.status.set(id, "running");
    this.slotHolders.add(id);
    this.active++;
    const started = Date.now();
    this.launchedAt.set(id, started);
    this.cachedReady.delete(id);
    this.runStep(node)
      .then(({ result, meta }) => this.complete(node, result, { ...meta, durationMs: Date.now() - started, ...this.laneMeta(id) }))
      .catch((err: unknown) => this.handleFailure(node, err, started))
      .finally(() => {
        this.slotHolders.delete(id);
        this.active--;
        this.pump();
        this.checkDone();
      });
  }

  /** Converts a thrown error into failure, cancellation or (with onError=continue) an error output. */
  private handleFailure(node: StepNode, err: unknown, started: number): void {
    const def = this.opts.registry.get(node.type)!;
    if (err instanceof CancelledError || this.abort.signal.aborted) {
      this.status.set(node.id, "cancelled");
      this.opts.emit({ type: "step.failed", nodeId: node.id, data: { error: "Cancelled", cancelled: true, ...this.usageMeta(node.id) } });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (def.retryable && node.onError === "continue") {
      this.opts.emit({ type: "step.log", nodeId: node.id, data: { message: `Failed but continuing: ${message}` } });
      this.complete(node, { output: { error: { message } } }, { durationMs: Date.now() - started, handledError: true, ...this.laneMeta(node.id) });
      return;
    }
    this.status.set(node.id, "failed");
    this.opts.emit({ type: "step.failed", nodeId: node.id, data: { error: message, durationMs: Date.now() - started, ...this.usageMeta(node.id) } });
    this.failure = `Step '${node.name}' failed: ${message}`;
    this.heap.clear();
    this.abort.abort(new CancelledError());
  }

  /**
   * Produces a step's result: from the seed, from the memo cache, or by running it with
   * retries. Returns metadata that ends up in the journal.
   */
  private async runStep(node: StepNode): Promise<{ result: CachedResult; meta: JsonObject }> {
    const { registry, emit } = this.opts;
    const def = registry.get(node.type)!;
    const seeded = this.opts.seed?.get(node.id);
    if (seeded) return { result: seeded, meta: { seeded: true } };

    const secrets = this.opts.secrets ?? {};
    const { config, cacheable, key } = this.resolve(node, def);
    if (cacheable && this.opts.useCache !== false) {
      const hit = this.opts.cache!.get(key);
      if (hit) return { result: hit, meta: { cached: true, cacheKey: key.slice(0, 12) } };
    }

    const configured = node.retry?.attempts;
    for (let attempt = 1; ; attempt++) {
      emit({ type: "step.started", nodeId: node.id, data: { attempt, config: def.rawKeys?.length ? null : config } });
      try {
        const result = await this.attempt(def, node, config, attempt);
        // A result carrying a secret value would sit in the cache table in plain text.
        if (cacheable && !containsSecret(result.output, secrets)) this.opts.cache!.set(key, result);
        return { result, meta: { attempt, cacheKey: cacheable ? key.slice(0, 12) : null } };
      } catch (err) {
        if (this.abort.signal.aborted) throw new CancelledError();
        const { transient, permanent, retryAfterMs } = err as Partial<StepError>;
        // A step with no retry setting still rides out temporary failures twice.
        const retries = !def.retryable || permanent ? 0 : configured !== undefined ? Math.min(5, Math.max(0, configured)) : transient ? 2 : 0;
        if (attempt > retries) throw err;
        const delayMs = Math.max(backoffDelay(node.retry?.backoffMs ?? 1000, attempt), retryAfterMs ?? 0);
        emit({ type: "step.retry", nodeId: node.id, data: { attempt, delayMs, error: (err as Error).message } });
        await sleep(delayMs, this.abort.signal);
      }
    }
  }

  /** A step's resolved config and, when it may be cached, its cache key. */
  private resolve(node: StepNode, def: StepDefinition): { config: JsonObject; cacheable: boolean; key: string } {
    const files = this.opts.files ?? {};
    const fileScope = Object.fromEntries(Object.values(files).map((f) => [f.name, { text: f.text, data: f.data, name: f.name, type: f.type, hash: f.version }]));
    const scope = { input: this.opts.input, steps: this.outputs, secrets: this.opts.secrets ?? {}, memory: this.opts.memorySnapshot ?? {}, files: fileScope };
    const config = resolveDeep(node.config, scope, def.rawKeys) as JsonObject;
    // Filled before hashing, so cached AI answers are never shared across models.
    if (def.usesModel && !config.model && this.opts.model) config.model = this.opts.model;
    const cacheable = !!this.opts.cache && def.cacheable(node) && node.cache !== false && !readsMemory(node.config, def.rawKeys);
    const key = cacheable ? cacheKey(node.type, def.cacheExtra ? { ...config, $extra: def.cacheExtra(config, files) } : config) : "";
    return { config, cacheable, key };
  }

  /** A step's learned duration, or its type's base weight before any runs. */
  private estimate(n: StepNode): number {
    return this.opts.weightOf?.(n) ?? this.opts.registry.get(n.type)!.baseWeightMs;
  }

  /** Time a running step has spent working, not counting waits for the model lane. */
  private workedMs(id: string, now: number): number {
    const since = this.laneWaitingSince.get(id);
    return now - (this.launchedAt.get(id) ?? now) - (this.laneWait.get(id) ?? 0) - (since === undefined ? 0 : now - since);
  }

  /**
   * Recomputes ranks from what has happened so far; they set the priority of model-lane requests
   * and of Map children. The ready queue needs no re-ordering: a ready step's descendants are all
   * still pending, so live changes elsewhere never change its rank (least slack equals highest rank).
   */
  private rerank(): void {
    const now = Date.now();
    this.ranks = upwardRanks(this.index, (n) => {
      const s = this.status.get(n.id);
      const state = s === "ready" ? "ready" : s === "running" || s === "waiting" ? "running" : s === "pending" ? "pending" : "done";
      return liveWeight(this.estimate(n), state, state === "running" ? this.workedMs(n.id, now) : 0, this.cachedReady.has(n.id));
    });
  }

  /** `laneWaitMs` for steps that used the model lane. */
  private laneMeta(id: string): JsonObject {
    return { ...(this.laneWait.has(id) ? { laneWaitMs: this.laneWait.get(id)! } : {}), ...this.usageMeta(id) };
  }

  private usageMeta(id: string): JsonObject {
    const usage = this.usage.get(id);
    const childUsage = this.childUsage.get(id);
    return { ...(usage ? { usage } : {}), ...(childUsage ? { childUsage } : {}) };
  }

  private spend(into: Map<string, Usage>, id: string, usage: Usage): void {
    into.set(id, addUsage(into.get(id), usage));
  }

  private limited(id: string): AiProvider {
    const { ai, budget } = this.opts;
    if (!budget) return ai;
    return budgeted(ai, budget, () => this.opts.emit({ type: "step.log", nodeId: id, data: { message: "The service didn't say how many tokens it used, so the run's limit can't count this call" } }));
  }

  /** Counts every answer a step gets, including ones it then rejects. */
  private metered(id: string, ai: AiProvider): AiProvider {
    return {
      name: ai.name,
      defaultModel: ai.defaultModel,
      listModels: () => ai.listModels(),
      chat: async (req) => {
        const answer = await ai.chat(req);
        this.spend(this.usage, id, oneCall(answer.usage));
        return answer;
      },
    };
  }

  /** Whether a ready step's result is already cached (it will finish at once). */
  private predictCached(node: StepNode): boolean {
    if (!this.opts.cache?.has || this.opts.useCache === false) return false;
    try {
      const { cacheable, key } = this.resolve(node, this.opts.registry.get(node.type)!);
      return cacheable && this.opts.cache.has(key);
    } catch {
      return false; // the real error shows when the step runs
    }
  }

  /** One attempt of a step, bounded by the run's abort signal and (unless waiting) a timeout. */
  private async attempt(def: StepDefinition, node: StepNode, config: JsonObject, attempt: number): Promise<CachedResult> {
    const timeoutMs = this.opts.stepTimeoutMs ?? 120_000;
    const local = new AbortController();
    /** Propagates run-level aborts into this attempt. */
    const forward = () => local.abort(this.abort.signal.reason);
    this.abort.signal.addEventListener("abort", forward, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** (Re)arms the per-attempt timeout. */
    const arm = () => {
      timer = setTimeout(() => local.abort(new Error(`Step timed out after ${timeoutMs} ms`)), timeoutMs);
    };
    arm();

    const ctx: StepContext = {
      runId: this.opts.runId,
      node,
      attempt,
      signal: local.signal,
      // The budget sits inside the lane, so a call that queued is checked when its turn comes.
      ai: this.metered(node.id, this.opts.lane
        ? lanedProvider(
            this.limited(node.id),
            this.opts.lane,
            () => ({ priority: (this.opts.priorityBase ?? 0) + (this.ranks.get(node.id) ?? 0), interactive: this.opts.interactive ?? true, signal: local.signal }),
            (grant) => {
              this.laneWaitingSince.delete(node.id);
              this.laneWait.set(node.id, (this.laneWait.get(node.id) ?? 0) + grant.waitedMs);
              arm(); // the step's own timeout covers the model call, not the wait
              if (grant.waitedMs >= 1000) this.opts.emit({ type: "step.log", nodeId: node.id, data: { message: `Waited ${Math.round(grant.waitedMs / 1000)} s for the model (${grant.ahead} ahead)` } });
            },
            () => {
              clearTimeout(timer);
              this.releaseSlot(node.id);
              this.laneWaitingSince.set(node.id, Date.now());
              if (!this.laneWait.has(node.id)) this.laneWait.set(node.id, 0);
            },
          )
        : this.limited(node.id)),
      memory: this.memory,
      files: this.opts.files ?? {},
      log: (message) => this.opts.emit({ type: "step.log", nodeId: node.id, data: { message } }),
      startChild: (workflowId, input) => {
        if (!this.opts.startChild) throw new Error("Child runs are not available here");
        return this.opts.startChild(workflowId, input, (this.opts.priorityBase ?? 0) + (this.ranks.get(node.id) ?? 0));
      },
      runChild: (workflowId, input) => {
        if (!this.opts.runChild) throw new Error("Child runs are not available here");
        clearTimeout(timer); // child runs manage their own step timeouts
        return this.opts.runChild(workflowId, input, local.signal, (this.opts.priorityBase ?? 0) + (this.ranks.get(node.id) ?? 0), (u) => this.spend(this.childUsage, node.id, u));
      },
      waitForApproval: async (message, details) => {
        if (!this.opts.waitForApproval) throw new Error("Approvals are not available here");
        clearTimeout(timer);
        this.releaseSlot(node.id);
        this.status.set(node.id, "waiting");
        this.opts.emit({ type: "step.waiting", nodeId: node.id, data: { message, details } });
        const decision = await this.opts.waitForApproval(node.id, message, details, local.signal);
        this.status.set(node.id, "running");
        this.opts.emit({ type: "step.resumed", nodeId: node.id, data: { decision: decision.decision, comment: decision.comment } });
        return decision;
      },
    };

    let succeeded = false;
    try {
      const res = await raceAbort(def.run(config, ctx), local.signal);
      succeeded = true;
      return { output: toJson(res.output), ...(res.handles ? { handles: res.handles } : {}) };
    } catch (err) {
      if (local.signal.aborted && !this.abort.signal.aborted) throw local.signal.reason;
      throw err;
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener("abort", forward);
      // Whatever a failed attempt still has going (Map's other child runs) stops with it.
      if (!succeeded) local.abort(new CancelledError());
    }
  }

  /** Frees a step's concurrency slot early (used while it waits on a human). */
  private releaseSlot(id: string): void {
    if (this.slotHolders.delete(id)) this.pump();
  }

  /** Records a finished step and sends tokens down its outgoing edges. */
  private complete(node: StepNode, result: CachedResult, meta: JsonObject): void {
    this.outputs[node.id] = result.output;
    this.status.set(node.id, "done");
    this.opts.emit({
      type: "step.completed",
      nodeId: node.id,
      data: { output: result.output, handles: result.handles ?? null, ...meta },
    });
    this.propagate(node.id, result.handles);
    // Re-rank and pump only after *all* successors are queued, so the heap can order them.
    this.rerank();
    this.pump();
  }

  /** Places live/dead tokens on a step's outgoing edges and settles each target. */
  private propagate(id: string, handles: string[] | undefined): void {
    for (const e of this.index.outgoing.get(id) ?? []) {
      const live = handles === undefined || handles.includes(e.sourceHandle ?? "");
      this.tokens.set(e.id, live ? "live" : "dead");
      this.settle(e.target);
    }
  }

  /** Once all incoming tokens are present: queue the step (any live) or skip it (all dead). */
  private settle(id: string): void {
    if (this.status.get(id) !== "pending") return;
    const incoming = this.index.incoming.get(id) ?? [];
    if (!incoming.every((e) => this.tokens.has(e.id))) return;
    if (incoming.some((e) => this.tokens.get(e.id) === "live")) {
      this.status.set(id, "ready");
      const seq = this.seq++;
      const instant = this.predictCached(this.index.nodes.get(id)!);
      if (instant) this.cachedReady.add(id);
      this.heap.push({ id, rank: this.ranks.get(id) ?? 0, seq, instant });
    } else {
      this.status.set(id, "skipped");
      this.opts.emit({ type: "step.skipped", nodeId: id });
      this.propagate(id, []);
    }
  }
}
