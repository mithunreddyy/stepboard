/**
 * Thin repositories over SQLite. Each owns one table and converts rows ↔ domain objects.
 * JSON columns are serialised here so the rest of the code only sees typed values.
 */
import { PLAIN, type Vault } from "./vault.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CachedResult, StepCache } from "../engine/cache.ts";
import type { Json, JsonObject, RunEvent, RunStatus, Workflow, WorkflowGraph } from "../engine/types.ts";

/** Current time as ISO text. */
const now = () => new Date().toISOString();

/** Parses a JSON column, tolerating NULL. */
function parse<T>(text: unknown, fallback: T): T {
  if (typeof text !== "string") return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Raw row of the workflows table. */
interface WorkflowRow {
  id: string;
  name: string;
  description: string;
  graph: string;
  version: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

/** Converts a workflows row into a Workflow. */
function toWorkflow(r: WorkflowRow): Workflow {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    graph: parse<WorkflowGraph>(r.graph, { nodes: [], edges: [] }),
    version: r.version,
    enabled: !!r.enabled,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const VERSIONS_KEPT = 50;
const VERSION_GAP_MS = 5 * 60_000;

/** CRUD for workflows. Saving bumps `version`; optimistic concurrency via `expectedVersion`. */
export class WorkflowRepo {
  private db: DatabaseSync;
  private vault: Vault;
  /** Uses the app's single node:sqlite connection; calls are synchronous, so no pool is needed. */
  constructor(db: DatabaseSync, vault: Vault = PLAIN) {
    this.db = db;
    this.vault = vault;
  }

  /** All workflows, most recently edited first. */
  list(): Workflow[] {
    return (this.db.prepare("SELECT * FROM workflows ORDER BY updated_at DESC").all() as unknown as WorkflowRow[]).map(toWorkflow);
  }

  /** Returns undefined rather than throwing, so callers decide between a 404 and a fallback. */
  get(id: string): Workflow | undefined {
    const r = this.db.prepare("SELECT * FROM workflows WHERE id = ?").get(id) as unknown as WorkflowRow | undefined;
    return r ? toWorkflow(r) : undefined;
  }

  /** Generates a short wf_ id unless one is given; examples use fixed ids so map steps can reference them. */
  create(data: { name: string; description?: string; graph: WorkflowGraph; id?: string }): Workflow {
    const id = data.id ?? `wf_${randomUUID().slice(0, 8)}`;
    const t = now();
    this.db.prepare("INSERT INTO workflows (id, name, description, graph, version, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, ?, ?)").run(id, data.name, data.description ?? "", JSON.stringify(data.graph), t, t);
    return this.get(id)!;
  }

  /** Kept out of `Workflow` objects so it can't leak through list or get responses. */
  hookSecret(id: string): string | null {
    const r = this.db.prepare("SELECT hook_secret FROM workflows WHERE id = ?").get(id) as { hook_secret: string | null } | undefined;
    return r?.hook_secret ? this.vault.open(r.hook_secret) : null;
  }

  setHookSecret(id: string, secret: string | null): void {
    if (this.db.prepare("UPDATE workflows SET hook_secret = ? WHERE id = ?").run(secret === null ? null : this.vault.seal(secret), id).changes === 0) throw new NotFoundError(`Workflow ${id} not found`);
  }

  /**
   * Updates fields. If `expectedVersion` is given and differs from the stored version the save
   * is rejected, so two editors (e.g. a person and the Composer) cannot silently overwrite.
   */
  update(id: string, patch: { name?: string; description?: string; graph?: WorkflowGraph; enabled?: boolean }, expectedVersion?: number): Workflow {
    const cur = this.get(id);
    if (!cur) throw new NotFoundError(`Workflow ${id} not found`);
    if (expectedVersion !== undefined && expectedVersion !== cur.version) throw new ConflictError(`Workflow was changed elsewhere (version ${cur.version}, you had ${expectedVersion})`);
    const next = { ...cur, ...patch };
    const bump = patch.graph !== undefined ? 1 : 0;
    if (patch.graph !== undefined && JSON.stringify(patch.graph) !== JSON.stringify(cur.graph)) this.remember(cur, false);
    this.db
      .prepare("UPDATE workflows SET name = ?, description = ?, graph = ?, enabled = ?, version = version + ?, updated_at = ? WHERE id = ?")
      .run(next.name, next.description, JSON.stringify(next.graph), next.enabled ? 1 : 0, bump, now(), id);
    return this.get(id)!;
  }

  /**
   * Keeps the graph that is about to be replaced. Saves arrive every few hundred milliseconds
   * while someone edits, so unless `always`, one is kept per five minutes: the state before a
   * burst of editing rather than every keystroke.
   */
  private remember(wf: Workflow, always: boolean, at = new Date()): void {
    const last = this.db.prepare("SELECT saved_at FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC LIMIT 1").get(wf.id) as { saved_at: string } | undefined;
    if (!always && last && at.getTime() - Date.parse(last.saved_at) < VERSION_GAP_MS) return;
    this.db.prepare("INSERT OR IGNORE INTO workflow_versions (workflow_id, version, graph, saved_at) VALUES (?, ?, ?, ?)").run(wf.id, wf.version, JSON.stringify(wf.graph), at.toISOString());
    this.db.prepare("DELETE FROM workflow_versions WHERE workflow_id = ? AND version NOT IN (SELECT version FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC LIMIT ?)").run(wf.id, wf.id, VERSIONS_KEPT);
  }

  /** Earlier graphs, newest first. */
  versions(id: string): { version: number; savedAt: string; graph: WorkflowGraph }[] {
    const rows = this.db.prepare("SELECT version, saved_at, graph FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC").all(id) as { version: number; saved_at: string; graph: string }[];
    return rows.map((r) => ({ version: r.version, savedAt: r.saved_at, graph: parse<WorkflowGraph>(r.graph, { nodes: [], edges: [] }) }));
  }

  /** Puts an earlier graph back as a new version; the one it replaces is kept. */
  restoreVersion(id: string, version: number): Workflow {
    const cur = this.get(id);
    const old = this.versions(id).find((v) => v.version === version);
    if (!cur || !old) throw new NotFoundError(`Version ${version} of workflow ${id} not found`);
    this.remember(cur, true);
    return this.update(id, { graph: old.graph });
  }

  /** Deletes a workflow and its runs, events, stats and approvals. */
  delete(id: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE workflow_id = ?)").run(id);
      this.db.prepare("DELETE FROM runs WHERE workflow_id = ?").run(id);
      this.db.prepare("DELETE FROM approvals WHERE workflow_id = ?").run(id);
      this.db.prepare("DELETE FROM step_stats WHERE workflow_id = ?").run(id);
      this.db.prepare("DELETE FROM workflow_versions WHERE workflow_id = ?").run(id);
      this.db.prepare("DELETE FROM workflow_checks WHERE workflow_id = ?").run(id);
      this.db.prepare("DELETE FROM workflows WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}

/** A stored run (without its events). */
export interface RunRecord {
  id: string;
  workflowId: string;
  workflowVersion: number;
  graph: WorkflowGraph;
  status: RunStatus;
  trigger: string;
  input: Json;
  output: Json;
  error: string | null;
  parentRunId: string | null;
  forkedFrom: { runId: string; nodeId: string } | null;
  useCache: boolean;
  /** Model for AI steps that don't name one; null means the provider's default. */
  model: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/** Converts a runs row. */
function toRun(r: Record<string, unknown>): RunRecord {
  return {
    id: r.id as string,
    workflowId: r.workflow_id as string,
    workflowVersion: r.workflow_version as number,
    graph: parse(r.graph, { nodes: [], edges: [] }),
    status: r.status as RunStatus,
    trigger: r.trigger as string,
    input: parse<Json>(r.input, null),
    output: parse<Json>(r.output, null),
    error: (r.error as string | null) ?? null,
    parentRunId: (r.parent_run_id as string | null) ?? null,
    forkedFrom: parse(r.forked_from, null),
    useCache: !!r.use_cache,
    model: (r.model as string | null) ?? null,
    startedAt: r.started_at as string,
    finishedAt: (r.finished_at as string | null) ?? null,
  };
}

/** Runs and their append-only event journal. */
export class RunRepo {
  private db: DatabaseSync;
  /** Shares the same connection as WorkflowRepo. */
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Inserts a run in `queued` state. */
  create(r: Omit<RunRecord, "status" | "output" | "error" | "startedAt" | "finishedAt">): RunRecord {
    this.db
      .prepare("INSERT INTO runs (id, workflow_id, workflow_version, graph, status, trigger, input, parent_run_id, forked_from, use_cache, model, started_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, r.workflowId, r.workflowVersion, JSON.stringify(r.graph), r.trigger, JSON.stringify(r.input), r.parentRunId, r.forkedFrom ? JSON.stringify(r.forkedFrom) : null, r.useCache ? 1 : 0, r.model, now());
    return this.get(r.id)!;
  }

  /** Returns undefined rather than throwing, like WorkflowRepo.get. */
  get(id: string): RunRecord | undefined {
    const r = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? toRun(r) : undefined;
  }

  /** Recent runs of a workflow (graph omitted for size). */
  listForWorkflow(workflowId: string, limit = 50): Omit<RunRecord, "graph">[] {
    const rows = this.db.prepare("SELECT * FROM runs WHERE workflow_id = ? ORDER BY started_at DESC LIMIT ?").all(workflowId, limit) as Record<string, unknown>[];
    return rows.map((r) => {
      const { graph: _g, ...rest } = toRun(r);
      return rest;
    });
  }

  /** How many of a workflow's runs are queued, running or waiting. */
  activeCount(workflowId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE workflow_id = ? AND status IN ('queued', 'running', 'waiting')").get(workflowId) as { n: number };
    return Number(row.n);
  }

  /** Runs currently in one of the given states (used for crash recovery). */
  listByStatus(statuses: RunStatus[]): RunRecord[] {
    const q = `SELECT * FROM runs WHERE status IN (${statuses.map(() => "?").join(",")})`;
    return (this.db.prepare(q).all(...statuses) as Record<string, unknown>[]).map(toRun);
  }

  /** Updates status; terminal states also store output/error and the finish time. */
  setStatus(id: string, status: RunStatus, result?: { output?: Json; error?: string | null }): void {
    const terminal = !["queued", "running", "waiting"].includes(status);
    this.db
      .prepare("UPDATE runs SET status = ?, output = COALESCE(?, output), error = COALESCE(?, error), finished_at = CASE WHEN ? THEN ? ELSE finished_at END WHERE id = ?")
      .run(status, result?.output !== undefined ? JSON.stringify(result.output) : null, result?.error ?? null, terminal ? 1 : 0, now(), id);
  }

  /** Written synchronously before the event is broadcast, so the journal is never behind the board. */
  appendEvent(e: RunEvent): void {
    this.db.prepare("INSERT INTO run_events (run_id, seq, ts, type, node_id, data) VALUES (?, ?, ?, ?, ?, ?)").run(e.runId, e.seq, e.ts, e.type, e.nodeId ?? null, e.data ? JSON.stringify(e.data) : null);
  }

  /** Journal of a run in order, optionally only events after `afterSeq`. */
  /** The journals of every run this one started, directly or further down. */
  descendantEvents(runId: string): RunEvent[] {
    const rows = this.db
      .prepare("WITH RECURSIVE tree(id) AS (SELECT id FROM runs WHERE parent_run_id = ? UNION SELECT r.id FROM runs r JOIN tree t ON r.parent_run_id = t.id) SELECT id FROM tree")
      .all(runId) as { id: string }[];
    return rows.flatMap((r) => this.events(r.id));
  }

  events(runId: string, afterSeq = 0): RunEvent[] {
    const rows = this.db.prepare("SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq").all(runId, afterSeq) as Record<string, unknown>[];
    return rows.map((r) => ({
      runId: r.run_id as string,
      seq: r.seq as number,
      ts: r.ts as string,
      type: r.type as RunEvent["type"],
      ...(r.node_id ? { nodeId: r.node_id as string } : {}),
      ...(r.data ? { data: parse(r.data, {}) } : {}),
    }));
  }

  /** Highest sequence number in a run's journal (0 if empty). */
  lastSeq(runId: string): number {
    const r = this.db.prepare("SELECT MAX(seq) AS s FROM run_events WHERE run_id = ?").get(runId) as { s: number | null };
    return r.s ?? 0;
  }
}

/** SQLite-backed memo cache, with a hit counter for the insights panel. */
export class SqliteStepCache implements StepCache {
  private db: DatabaseSync;
  /** Shares the same connection as WorkflowRepo. */
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Looks up a result and counts the hit. */
  has(key: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM step_cache WHERE key = ?").get(key);
  }

  get(key: string): CachedResult | undefined {
    const r = this.db.prepare("SELECT result FROM step_cache WHERE key = ?").get(key) as { result: string } | undefined;
    if (!r) return undefined;
    this.db.prepare("UPDATE step_cache SET hits = hits + 1, used_at = ? WHERE key = ?").run(now(), key);
    return parse<CachedResult>(r.result, { output: null });
  }

  /** Stores (or replaces) a result. */
  set(key: string, value: CachedResult): void {
    this.db.prepare("INSERT OR REPLACE INTO step_cache (key, result, created_at, hits, used_at) VALUES (?, ?, ?, 0, ?)").run(key, JSON.stringify(value), now(), now());
  }

  /** Totals for the insights panel. */
  stats(): { entries: number; hits: number } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(hits), 0) AS h FROM step_cache").get() as { n: number; h: number };
    return { entries: r.n, hits: r.h };
  }

  /** Empties the cache; the next run recomputes every pure step. */
  clear(): void {
    this.db.exec("DELETE FROM step_cache");
  }
}

/**
 * Learned step durations as an exponentially weighted moving average:
 *   ewma' = α·sample + (1−α)·ewma,  α = 0.3
 * Recent runs dominate, but a single outlier does not swing the scheduler's ranking.
 */
export class StatsRepo {
  private db: DatabaseSync;
  static readonly ALPHA = 0.3;
  /** Shares the same connection as WorkflowRepo. */
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Folds one duration sample into the moving average. */
  record(workflowId: string, nodeId: string, ms: number): void {
    const cur = this.db.prepare("SELECT ewma_ms, samples FROM step_stats WHERE workflow_id = ? AND node_id = ?").get(workflowId, nodeId) as { ewma_ms: number; samples: number } | undefined;
    const ewma = cur ? StatsRepo.ALPHA * ms + (1 - StatsRepo.ALPHA) * cur.ewma_ms : ms;
    this.db.prepare("INSERT OR REPLACE INTO step_stats (workflow_id, node_id, ewma_ms, samples) VALUES (?, ?, ?, ?)").run(workflowId, nodeId, ewma, (cur?.samples ?? 0) + 1);
  }

  /** All averages for a workflow, keyed by node id. */
  forWorkflow(workflowId: string): Map<string, { ewmaMs: number; samples: number }> {
    const rows = this.db.prepare("SELECT node_id, ewma_ms, samples FROM step_stats WHERE workflow_id = ?").all(workflowId) as { node_id: string; ewma_ms: number; samples: number }[];
    return new Map(rows.map((r) => [r.node_id, { ewmaMs: r.ewma_ms, samples: r.samples }]));
  }
}

/** A pending or decided approval request. */
export interface ApprovalRecord {
  runId: string;
  nodeId: string;
  workflowId: string;
  message: string;
  details: Json;
  status: "pending" | "decided" | "cancelled";
  decision: "approve" | "reject" | null;
  comment: string | null;
  createdAt: string;
  decidedAt: string | null;
}

/** Approval requests (the inbox). */
export class ApprovalRepo {
  private db: DatabaseSync;
  /** Shares the same connection as WorkflowRepo. */
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Opens (or re-opens after recovery) a pending request. */
  open(a: { runId: string; nodeId: string; workflowId: string; message: string; details: Json }): void {
    this.db
      .prepare("INSERT OR REPLACE INTO approvals (run_id, node_id, workflow_id, message, details, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
      .run(a.runId, a.nodeId, a.workflowId, a.message, JSON.stringify(a.details), now());
  }

  /**
   * Records a decision. Returns false if the request was not pending. The first decision wins
   * and later clicks are ignored.
   */
  decide(runId: string, nodeId: string, decision: "approve" | "reject", comment: string): boolean {
    const res = this.db
      .prepare("UPDATE approvals SET status = 'decided', decision = ?, comment = ?, decided_at = ? WHERE run_id = ? AND node_id = ? AND status = 'pending'")
      .run(decision, comment, now(), runId, nodeId);
    return Number(res.changes) > 0;
  }

  /** Marks every pending request of a run as cancelled. */
  cancelRun(runId: string): void {
    this.db.prepare("UPDATE approvals SET status = 'cancelled' WHERE run_id = ? AND status = 'pending'").run(runId);
  }

  /** Lists requests, newest first. */
  list(status?: ApprovalRecord["status"]): ApprovalRecord[] {
    const rows = (status
      ? this.db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC").all(status)
      : this.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100").all()) as Record<string, unknown>[];
    return rows.map(toApproval);
  }

  /** Returns undefined when the run never reached that approval. */
  get(runId: string, nodeId: string): ApprovalRecord | undefined {
    const r = this.db.prepare("SELECT * FROM approvals WHERE run_id = ? AND node_id = ?").get(runId, nodeId) as Record<string, unknown> | undefined;
    return r ? toApproval(r) : undefined;
  }
}

/** Converts an approvals row. */
function toApproval(r: Record<string, unknown>): ApprovalRecord {
  return {
      runId: r.run_id as string,
      nodeId: r.node_id as string,
      workflowId: r.workflow_id as string,
      message: r.message as string,
      details: parse<Json>(r.details, null),
      status: r.status as ApprovalRecord["status"],
      decision: (r.decision as ApprovalRecord["decision"]) ?? null,
      comment: (r.comment as string | null) ?? null,
      createdAt: r.created_at as string,
      decidedAt: (r.decided_at as string | null) ?? null,
  };
}

/** Secret names double as template keys (`{{ secrets.name }}`), so they stay identifier-safe. */
const SECRET_NAME = /^[a-z0-9_]{1,64}$/;

/** Named secret values. Values only leave this class through `all()`, for the executor. */
export class SecretRepo {
  private db: DatabaseSync;
  private vault: Vault;
  constructor(db: DatabaseSync, vault: Vault = PLAIN) {
    this.db = db;
    this.vault = vault;
  }

  list(): { name: string; updatedAt: string }[] {
    return (this.db.prepare("SELECT name, updated_at FROM secrets ORDER BY name").all() as { name: string; updated_at: string }[]).map((r) => ({ name: r.name, updatedAt: r.updated_at }));
  }

  all(): Record<string, string> {
    const rows = this.db.prepare("SELECT name, value FROM secrets").all() as { name: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.name, this.vault.open(r.value)]));
  }

  set(name: string, value: string): { name: string; updatedAt: string } {
    if (!SECRET_NAME.test(name)) throw new ValidationError("A secret name uses 1 to 64 lowercase letters, digits or underscores");
    if (!value) throw new ValidationError("A secret needs a value");
    const t = now();
    this.db.prepare("INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(name, this.vault.seal(value), t);
    return { name, updatedAt: t };
  }

  delete(name: string): boolean {
    return this.db.prepare("DELETE FROM secrets WHERE name = ?").run(name).changes > 0;
  }
}

/** What the board saved about the AI provider. The key never leaves the server again. */
export interface AiSettings {
  baseUrl: string;
  model: string;
  apiKey: string;
  /** Requests sent to the service at once. */
  slots?: number;
}

/** Settings changed from the board. */
export class SettingsRepo {
  private db: DatabaseSync;
  private vault: Vault;
  constructor(db: DatabaseSync, vault: Vault = PLAIN) {
    this.db = db;
    this.vault = vault;
  }

  ai(): AiSettings | null {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = 'ai'").get() as { value: string } | undefined;
    const saved = r ? parse<AiSettings | null>(r.value, null) : null;
    return saved && saved.apiKey ? { ...saved, apiKey: this.vault.open(saved.apiKey) } : saved;
  }

  setAi(value: AiSettings | null): void {
    if (value) this.db.prepare("INSERT INTO settings (key, value) VALUES ('ai', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(value.apiKey ? { ...value, apiKey: this.vault.seal(value.apiKey) } : value));
    else this.db.prepare("DELETE FROM settings WHERE key = 'ai'").run();
  }
}

/** Cursors that let a trigger survive restarts without refiring or missing events. */
export class TriggerStateRepo {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(workflowId: string, kind: string): JsonObject | undefined {
    const r = this.db.prepare("SELECT state FROM trigger_state WHERE workflow_id = ? AND kind = ?").get(workflowId, kind) as { state: string } | undefined;
    return r ? parse<JsonObject>(r.state, {}) : undefined;
  }

  set(workflowId: string, kind: string, state: JsonObject): void {
    this.db
      .prepare("INSERT INTO trigger_state (workflow_id, kind, state, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(workflow_id, kind) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at")
      .run(workflowId, kind, JSON.stringify(state), now());
  }

  /** Without `kind`, forgets every trigger cursor of the workflow (deleted workflows). */
  delete(workflowId: string, kind?: string): void {
    if (kind) this.db.prepare("DELETE FROM trigger_state WHERE workflow_id = ? AND kind = ?").run(workflowId, kind);
    else this.db.prepare("DELETE FROM trigger_state WHERE workflow_id = ?").run(workflowId);
  }
}

/** Allowed memory keys: usable as `memory.<key>` in templates. */
export const MEMORY_KEY = /^[A-Za-z0-9_]{1,64}$/;

/** Values a workflow keeps between runs (written by the Remember step). */
export class MemoryRepo {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  list(workflowId: string): { key: string; value: Json; updatedAt: string }[] {
    const rows = this.db.prepare("SELECT key, value, updated_at FROM workflow_memory WHERE workflow_id = ? ORDER BY key").all(workflowId) as { key: string; value: string; updated_at: string }[];
    return rows.map((r) => ({ key: r.key, value: parse<Json>(r.value, null), updatedAt: r.updated_at }));
  }

  all(workflowId: string): Record<string, Json> {
    return Object.fromEntries(this.list(workflowId).map((r) => [r.key, r.value]));
  }

  get(workflowId: string, key: string): Json | undefined {
    const r = this.db.prepare("SELECT value FROM workflow_memory WHERE workflow_id = ? AND key = ?").get(workflowId, key) as { value: string } | undefined;
    return r ? parse<Json>(r.value, null) : undefined;
  }

  set(workflowId: string, key: string, value: Json): void {
    if (!MEMORY_KEY.test(key)) throw new ValidationError("Memory keys must be letters, digits or _ (up to 64)");
    this.db
      .prepare("INSERT INTO workflow_memory (workflow_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(workflow_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(workflowId, key, JSON.stringify(value), now());
  }

  /** Without `key`, forgets every value of the workflow. Returns whether anything was removed. */
  delete(workflowId: string, key?: string): boolean {
    const r = key
      ? this.db.prepare("DELETE FROM workflow_memory WHERE workflow_id = ? AND key = ?").run(workflowId, key)
      : this.db.prepare("DELETE FROM workflow_memory WHERE workflow_id = ?").run(workflowId);
    return Number(r.changes) > 0;
  }
}

/** Hashed identities each Only new items step has already passed on. */
export class SeenRepo {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** The subset of `hashes` already recorded for the step. */
  known(workflowId: string, stepId: string, hashes: string[]): Set<string> {
    const out = new Set<string>();
    for (let i = 0; i < hashes.length; i += 500) {
      const chunk = hashes.slice(i, i + 500);
      const rows = this.db
        .prepare(`SELECT identity FROM seen_items WHERE workflow_id = ? AND step_id = ? AND identity IN (${chunk.map(() => "?").join(",")})`)
        .all(workflowId, stepId, ...chunk) as { identity: string }[];
      for (const r of rows) out.add(r.identity);
    }
    return out;
  }

  /** Records (or refreshes) identities, then keeps only the newest `keep` for the step. */
  commit(workflowId: string, stepId: string, hashes: string[], keep = 10_000): void {
    if (!hashes.length) return;
    this.db.exec("BEGIN");
    try {
      const top = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM seen_items WHERE workflow_id = ? AND step_id = ?").get(workflowId, stepId) as { s: number };
      const ins = this.db.prepare(
        "INSERT INTO seen_items (workflow_id, step_id, identity, seen_at, seq) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workflow_id, step_id, identity) DO UPDATE SET seen_at = excluded.seen_at, seq = excluded.seq",
      );
      const at = now();
      hashes.forEach((h, i) => ins.run(workflowId, stepId, h, at, top.s + i + 1));
      this.db
        .prepare("DELETE FROM seen_items WHERE workflow_id = ? AND step_id = ? AND seq <= (SELECT seq FROM seen_items WHERE workflow_id = ? AND step_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)")
        .run(workflowId, stepId, workflowId, stepId, keep);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  counts(workflowId: string): { stepId: string; count: number }[] {
    const rows = this.db.prepare("SELECT step_id, COUNT(*) AS count FROM seen_items WHERE workflow_id = ? GROUP BY step_id ORDER BY step_id").all(workflowId) as { step_id: string; count: number }[];
    return rows.map((r) => ({ stepId: r.step_id, count: Number(r.count) }));
  }

  /** Without `stepId`, forgets every step of the workflow. */
  clear(workflowId: string, stepId?: string): void {
    if (stepId) this.db.prepare("DELETE FROM seen_items WHERE workflow_id = ? AND step_id = ?").run(workflowId, stepId);
    else this.db.prepare("DELETE FROM seen_items WHERE workflow_id = ?").run(workflowId);
  }
}

/** Raised on invalid input (maps to HTTP 400). */
export class ValidationError extends Error {
  status = 400;
}

/** Raised when a resource does not exist (maps to HTTP 404). */
export class NotFoundError extends Error {
  status = 404;
}

/** Raised on optimistic-concurrency conflicts (maps to HTTP 409). */
export class ConflictError extends Error {
  status = 409;
}
