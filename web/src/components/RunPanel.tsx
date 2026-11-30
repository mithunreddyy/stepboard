/**
 * Runs tab of the inspector: run history, the selected run's result, a per-step timeline and,
 * for the selected step, its resolved inputs, output and log with "Re-run from here".
 */
import { formatMs, timeAgo, type StepView } from "../lib/run-state.ts";
import type { RunDetail, RunSummary, StepNode } from "../types.ts";
import { JsonView } from "./JsonView.tsx";

/** Props for the panel. */
interface Props {
  runs: RunSummary[];
  run: RunDetail | null;
  steps: Map<string, StepView> | null;
  nodes: StepNode[];
  selectedStep: StepNode | null;
  onSelectRun: (id: string | null) => void;
  onSelectStep: (id: string) => void;
  onFork: (nodeId: string) => void;
  onCancel: () => void;
  onDecide: (nodeId: string, decision: "approve" | "reject") => void;
}

/** Plain-language status names. */
const STATUS_TEXT: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting for approval",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

/** Describes how a run was started. */
function origin(r: RunSummary): string {
  if (r.forkedFrom) return `Re-run from ${r.forkedFrom.nodeId}`;
  if (r.parentRunId) return "Child of a map step";
  return { manual: "Started by hand", webhook: "Webhook", schedule: "Schedule", fork: "Re-run", map: "Map child" }[r.trigger] ?? r.trigger;
}

/** The run history list plus detail for the selected run. */
export function RunPanel({ runs, run, steps, nodes, selectedStep, onSelectRun, onSelectStep, onFork, onCancel, onDecide }: Props) {
  if (!run) {
    return (
      <div className="inspector-body">
        {runs.length === 0 ? (
          <p className="empty">No runs yet. Press Run to try this workflow with its sample input.</p>
        ) : (
          <ul className="run-list">
            {runs.map((r) => (
              <li key={r.id}>
                <button className="run-row" onClick={() => onSelectRun(r.id)}>
                  <span className={`pill pill-${r.status}`}>{STATUS_TEXT[r.status]}</span>
                  <span className="run-row-main">{origin(r)}</span>
                  <span className="run-row-time">{timeAgo(r.startedAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  const view = selectedStep ? steps?.get(selectedStep.id) : undefined;
  const ordered = nodes
    .map((n) => ({ node: n, v: steps?.get(n.id) }))
    .filter((x) => x.v && x.v.status !== "pending")
    .sort((a, b) => a.node.position.x - b.node.position.x);
  const live = run.status === "running" || run.status === "waiting" || run.status === "queued";

  return (
    <div className="inspector-body">
      <button className="btn btn-quiet back" onClick={() => onSelectRun(null)}>
        All runs
      </button>
      <div className="run-head">
        <span className={`pill pill-${run.status}`}>{STATUS_TEXT[run.status]}</span>
        <span className="muted">
          {origin(run)}, {timeAgo(run.startedAt)}
          {run.finishedAt ? `, took ${formatMs(new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime())}` : ""}
        </span>
        {live ? (
          <button className="btn btn-quiet" onClick={onCancel}>
            Cancel run
          </button>
        ) : (
          <a className="btn" href={`#/runs/${run.id}/report`}>
            Report
          </a>
        )}
      </div>
      <p className="muted run-model">AI model: {run.model ?? "server default"}</p>
      {run.error && <p className="issue issue-error">{run.error}</p>}

      {selectedStep && view ? (
        <section className="step-detail">
          <h3>{selectedStep.name}</h3>
          {view.status === "waiting" && (
            <div className="approval-inline">
              <p>{view.waitingMessage}</p>
              <div className="row">
                <button className="btn btn-primary" onClick={() => onDecide(selectedStep.id, "approve")}>
                  Approve
                </button>
                <button className="btn" onClick={() => onDecide(selectedStep.id, "reject")}>
                  Reject
                </button>
              </div>
            </div>
          )}
          {view.error && <p className="issue issue-error">{view.error}</p>}
          {view.config !== undefined && view.config !== null && (
            <>
              <h4>Resolved inputs</h4>
              <JsonView value={view.config} />
            </>
          )}
          <h4>Output</h4>
          <JsonView value={view.output} empty={view.status === "skipped" ? "Skipped, so no output" : "No output yet"} />
          {view.logs.length > 0 && (
            <>
              <h4>Log</h4>
              <pre className="json log">{view.logs.join("\n")}</pre>
            </>
          )}
          {!live && selectedStep.type !== "trigger" && (
            <button className="btn btn-primary" onClick={() => onFork(selectedStep.id)} title="Reuses every unaffected result and runs this step and everything after it again, with your latest edits">
              Re-run from this step
            </button>
          )}
        </section>
      ) : (
        <>
          <h4>Result</h4>
          <JsonView value={run.output ?? undefined} empty={live ? "Still running" : "This run produced no result"} />
          <h4>Input</h4>
          <JsonView value={run.input} />
        </>
      )}

      <h4>Timeline</h4>
      <ol className="timeline">
        {ordered.map(({ node, v }) => (
          <li key={node.id}>
            <button className={`timeline-row status-${v!.status} ${selectedStep?.id === node.id ? "is-current" : ""}`} onClick={() => onSelectStep(node.id)}>
              <span className="status-dot" aria-hidden />
              <span className="timeline-name">{node.name}</span>
              <span className="timeline-meta">{v!.status === "done" ? (v!.cached ? "cache" : v!.seeded ? "reused" : formatMs(v!.durationMs)) : v!.status}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
