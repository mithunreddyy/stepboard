/**
 * Routes enabled workflows to the trigger source for their trigger kind and keeps the sources in
 * step with edits. Sources own their timers; the hub only re-syncs (on every workflow change, and
 * on a slow fallback timer in case a change slipped past).
 */
import type { TriggerStateRepo } from "../db/repositories.ts";
import type { Json, JsonObject, Workflow } from "../engine/types.ts";

/** What a source may do: read and write its cursors, start runs, read the clock, fetch. */
export interface TriggerContext {
  state: TriggerStateRepo;
  start(workflowId: string, input: Json, trigger: string): void;
  now(): Date;
  fetch: typeof fetch;
}

/** Shown on the board; the web client turns it into a sentence in the viewer's time zone. */
export interface TriggerStatus {
  kind: string;
  lastCheckedAt: string | null;
  lastFiredAt: string | null;
  lastError: string | null;
  detail: JsonObject;
}

export interface TriggerSource {
  kind: string;
  /** Receives only enabled workflows whose trigger kind is this source's kind. */
  sync(workflows: Workflow[]): void;
  status(workflowId: string): TriggerStatus | null;
  stop(): void;
}

/** The trigger step's config, or null for a workflow without one. */
export function triggerConfig(w: Workflow): JsonObject | null {
  return (w.graph.nodes.find((n) => n.type === "trigger")?.config as JsonObject | undefined) ?? null;
}

/** The trigger kind; workflows saved before kinds existed start by hand. */
export function triggerKind(w: Workflow): string {
  const kind = triggerConfig(w)?.kind;
  return typeof kind === "string" && kind ? kind : "manual";
}

export class TriggerHub {
  private ctx: TriggerContext;
  private sources: TriggerSource[];
  private list: () => Workflow[];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(ctx: TriggerContext, sources: TriggerSource[], list: () => Workflow[]) {
    this.ctx = ctx;
    this.sources = sources;
    this.list = list;
  }

  sync(): void {
    const enabled = this.list().filter((w) => w.enabled);
    for (const s of this.sources) {
      try {
        s.sync(enabled.filter((w) => triggerKind(w) === s.kind));
      } catch (err) {
        console.error(`Trigger source '${s.kind}' failed to sync:`, err);
      }
    }
  }

  /** The fallback re-sync timer is unref'd so it never keeps the process alive on its own. */
  start(fallbackMs = 30_000): void {
    this.sync();
    this.timer = setInterval(() => this.sync(), fallbackMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    for (const s of this.sources) s.stop();
  }

  status(workflowId: string): TriggerStatus {
    const w = this.list().find((x) => x.id === workflowId);
    const kind = w ? triggerKind(w) : "manual";
    const source = this.sources.find((s) => s.kind === kind);
    return source?.status(workflowId) ?? { kind, lastCheckedAt: null, lastFiredAt: null, lastError: null, detail: {} };
  }

  /** Lets sources reach the shared context (tests and app wiring). */
  get context(): TriggerContext {
    return this.ctx;
  }
}
