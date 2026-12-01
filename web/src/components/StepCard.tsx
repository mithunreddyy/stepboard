/**
 * The custom React Flow node: one card per step. Run state, validation issues and the
 * critical-path flag come from BoardContext so overlays never mutate React Flow's node objects.
 */
import { Button } from "@/components/ui/button";
import { Handle, NodeToolbar, Position, type NodeProps } from "@xyflow/react";
import { createContext, memo, useContext } from "react";
import { handlesFor, type StepFlowNode } from "../lib/graph.ts";
import { formatMs, type StepView } from "../lib/run-state.ts";
import type { CatalogStep, Issue, TriggerStatus } from "../types.ts";
import { CopyIcon, RerunIcon, TrashIcon } from "./Icons.tsx";
import { triggerSentence } from "./TriggerStatus.tsx";

/** Everything the cards need besides their own step data. */
export interface BoardOverlay {
  catalog: Map<string, CatalogStep>;
  steps: Map<string, StepView> | null;
  issues: Issue[];
  critical: Set<string>;
  showCritical: boolean;
  weights: Map<string, number>;
  trigger: TriggerStatus | null;
  workflowId: string;
  /** Card toolbar actions. `fork` is null unless a finished run is open. */
  actions: CardActions;
}

/** What the toolbar over a selected card can do. */
export interface CardActions {
  duplicate: (id: string) => void;
  remove: (id: string) => void;
  fork: ((id: string) => void) | null;
}

const NO_ACTIONS: CardActions = { duplicate: () => undefined, remove: () => undefined, fork: null };

/** Context carrying the overlay to every card. */
export const BoardContext = createContext<BoardOverlay>({ catalog: new Map(), steps: null, issues: [], critical: new Set(), showCritical: false, weights: new Map(), trigger: null, workflowId: "", actions: NO_ACTIONS });

/** Short status text shown in the card footer during or after a run. */
function statusLabel(v: StepView): string {
  switch (v.status) {
    case "running":
      return v.attempt && v.attempt > 1 ? `Running (attempt ${v.attempt})` : "Running";
    case "waiting":
      return "Waiting for approval";
    case "done":
      if (v.seeded) return "Reused from earlier run";
      if (v.cached) return "Replayed from cache";
      return `Done in ${formatMs(v.durationMs)}`;
    case "skipped":
      return "Skipped: branch not taken";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    default:
      return "Queued";
  }
}

/** Renders one step card with its input and branch handles. */
function StepCardInner({ data, selected }: NodeProps<StepFlowNode>) {
  const { step } = data;
  const overlay = useContext(BoardContext);
  const def = overlay.catalog.get(step.type);
  const handles = handlesFor(step, overlay.catalog);
  const view = overlay.steps?.get(step.id);
  const errors = overlay.issues.filter((i) => i.nodeId === step.id && i.level === "error");
  const onCritical = overlay.showCritical && overlay.critical.has(step.id);
  const weight = overlay.weights.get(step.id);
  const classes = ["step-card", selected ? "is-selected" : "", view ? `run-${view.status}` : "", view?.cached || view?.seeded ? "is-replayed" : "", onCritical ? "on-critical" : "", errors.length ? "has-error" : ""].filter(Boolean).join(" ");

  return (
    <div className={classes}>
      <NodeToolbar isVisible={selected && step.type !== "trigger"} position={Position.Top} offset={10} className="card-toolbar" aria-label={`${step.name} actions`}>
        {overlay.actions.fork && step.type !== "trigger" && (
          <Button variant="ghost" size="icon" className="icon-btn" aria-label="Re-run from this step" title="Re-run from this step, reusing everything before it" onClick={() => overlay.actions.fork?.(step.id)}>
            <RerunIcon />
          </Button>
        )}
        {step.type !== "trigger" && (
          <>
            <Button variant="ghost" size="icon" className="icon-btn" aria-label="Duplicate step" title="Duplicate" onClick={() => overlay.actions.duplicate(step.id)}>
              <CopyIcon />
            </Button>
            <Button variant="ghost" size="icon" className="icon-btn icon-danger" aria-label="Delete step" title="Delete" onClick={() => overlay.actions.remove(step.id)}>
              <TrashIcon />
            </Button>
          </>
        )}
      </NodeToolbar>
      {step.type !== "trigger" && <Handle type="target" position={Position.Left} className="port port-in" />}
      <div className="step-card-head">
        <span className="step-type">{def?.label ?? step.type}</span>
        {onCritical && weight !== undefined && <span className="step-weight" title="Learned average duration">{formatMs(weight)}</span>}
      </div>
      <div className="step-name">{step.name}</div>
      <code className="step-id">steps.{step.id}</code>
      {step.type === "trigger" && (() => {
        const line = triggerSentence(overlay.trigger, step.config, overlay.workflowId);
        return (
          <p className={`trigger-line ${overlay.trigger?.lastError ? "is-error" : ""}`} title={line}>
            {line}
          </p>
        );
      })()}
      {view && view.status !== "pending" && (
        <div className={`step-status status-${view.status}`}>
          <span className="status-dot" aria-hidden />
          {statusLabel(view)}
        </div>
      )}
      {!view && errors.length > 0 && (
        <div className="step-status status-failed" title={errors.map((e) => e.message).join("\n")}>
          <span className="status-dot" aria-hidden />
          {errors.length === 1 ? "1 problem" : `${errors.length} problems`}
        </div>
      )}
      {handles ? (
        <div className="branch-list">
          {handles.map((h) => {
            const taken = view?.status === "done" && view.handles?.includes(h);
            return (
              <div key={h} className={`branch ${taken ? "is-taken" : ""}`}>
                <span>{h}</span>
                <Handle type="source" id={h} position={Position.Right} className="port port-branch" />
              </div>
            );
          })}
          {handles.length === 0 && <div className="branch branch-empty">Add branches in the inspector</div>}
        </div>
      ) : (
        step.type !== "output" && <Handle type="source" position={Position.Right} className="port port-out" />
      )}
    </div>
  );
}

/** Memoised so dragging one card doesn't re-render the rest. */
export const StepCard = memo(StepCardInner);
