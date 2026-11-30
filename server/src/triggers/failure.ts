/**
 * Failure handlers as a trigger source: a workflow whose trigger kind is `failure` runs when a
 * watched workflow's automatic run ends failed or interrupted, with the details as its input.
 *
 * Guards: only automatic runs count (a run you started by hand already shows you its failure);
 * Map child runs are reported through their parent; a handler never handles a handler, so no
 * loops; and each failed run is dispatched at most once per handler, across restarts.
 */
import type { Json, RunStatus, Workflow } from "../engine/types.ts";
import { triggerConfig, triggerKind, type TriggerContext, type TriggerSource, type TriggerStatus } from "./hub.ts";

/** Run triggers that start without a person pressing Run. */
export const AUTOMATIC_TRIGGERS = ["schedule", "folder", "page", "webhook"];

/** Starts a trigger's "skip" overlap setting applies to: every automatic start, handlers included. */
export const SKIPPABLE_TRIGGERS = [...AUTOMATIC_TRIGGERS, "failure"];

/** Run ids remembered per handler to avoid dispatching the same failure twice. */
const DISPATCHED_KEPT = 500;

/** What the source needs to know about a finished run. */
export type FinishedRun = {
  id: string;
  workflowId: string;
  trigger: string;
  status: RunStatus;
  error: string | null;
  parentRunId: string | null;
  startedAt: string;
  finishedAt: string | null;
};

/** Lookups the source cannot do from the run record alone. */
export interface FailureLookup {
  workflow(id: string): Workflow | undefined;
  /** Name of the step that failed (not one cancelled because of it), or null. */
  failedStep(runId: string): string | null;
}

/** The workflow ids a handler watches; empty means all. */
function watchOf(w: Workflow): string[] {
  const watch = triggerConfig(w)?.watch;
  return Array.isArray(watch) ? watch.filter((x): x is string => typeof x === "string") : [];
}

export class FailureTrigger implements TriggerSource {
  readonly kind = "failure";
  private ctx: TriggerContext;
  private look: FailureLookup;
  private handlers: Workflow[] = [];

  constructor(ctx: TriggerContext, look: FailureLookup) {
    this.ctx = ctx;
    this.look = look;
  }

  sync(workflows: Workflow[]): void {
    this.handlers = workflows;
  }

  stop(): void {}

  /** Called for every run status change; dispatches handlers for qualifying failures. */
  runFinished(run: FinishedRun): void {
    if (run.status !== "failed" && run.status !== "interrupted") return;
    if (!AUTOMATIC_TRIGGERS.includes(run.trigger) || run.parentRunId) return;
    const source = this.look.workflow(run.workflowId);
    if (!source || triggerKind(source) === this.kind) return;
    for (const h of this.handlers) {
      if (h.id === run.workflowId) continue;
      const watch = watchOf(h);
      if (watch.length && !watch.includes(run.workflowId)) continue;
      const state = this.ctx.state.get(h.id, this.kind) ?? {};
      const dispatched = Array.isArray(state.dispatched) ? state.dispatched.filter((x): x is string => typeof x === "string") : [];
      if (dispatched.includes(run.id)) continue;
      // Recorded before starting, so a crash mid-start cannot lead to a second dispatch.
      this.ctx.state.set(h.id, this.kind, { ...state, dispatched: [...dispatched, run.id].slice(-DISPATCHED_KEPT), lastFiredAt: this.ctx.now().toISOString() });
      const input: Json = {
        workflowId: run.workflowId,
        workflowName: source.name,
        runId: run.id,
        trigger: run.trigger,
        status: run.status,
        error: run.error,
        failedStep: this.look.failedStep(run.id),
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        reportUrl: `/#/runs/${run.id}/report`,
      };
      try {
        this.ctx.start(h.id, input, this.kind);
      } catch (err) {
        console.error(`Failure handler ${h.id} failed to start:`, err);
      }
    }
  }

  status(workflowId: string): TriggerStatus | null {
    const h = this.handlers.find((x) => x.id === workflowId);
    if (!h) return null;
    const state = this.ctx.state.get(workflowId, this.kind) ?? {};
    const watch = watchOf(h);
    return { kind: this.kind, lastCheckedAt: null, lastFiredAt: (state.lastFiredAt as string | undefined) ?? null, lastError: null, detail: { watching: watch.length ? watch.length : "all" } };
  }
}
