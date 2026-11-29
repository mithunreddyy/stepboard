/**
 * Left rail: workflow list, the approvals inbox entry, AI status, and the two ways to start a
 * workflow (blank, or described to the Composer). On narrow screens it becomes a drawer.
 */
import { useMediaQuery } from "../lib/media.ts";
import type { Health, WorkflowSummary } from "../types.ts";

/** Props for the rail. */
interface Props {
  workflows: WorkflowSummary[] | null;
  loadError: string | null;
  currentId: string | null;
  view: "board" | "approvals";
  pendingApprovals: number;
  health: Health | null;
  open: boolean;
  onClose: () => void;
  onOpen: (id: string) => void;
  onApprovals: () => void;
  onNew: () => void;
  onCompose: () => void;
  onRetry: () => void;
}

/** Plain description of how a workflow starts, from its trigger config. */
function startsOn(w: WorkflowSummary): string {
  const kind = w.trigger?.kind;
  if (kind === "schedule") return w.trigger?.cron ? `Schedule ${String(w.trigger.cron)}` : "Schedule (not set)";
  if (kind === "webhook") return "Webhook";
  return "Run by hand";
}

/** The workflow rail. */
export function Sidebar({ workflows, loadError, currentId, view, pendingApprovals, health, open, onClose, onOpen, onApprovals, onNew, onCompose, onRetry }: Props) {
  // Below 1100px the rail is a drawer; while closed it is off-screen and must not take focus.
  const isDrawer = useMediaQuery("(max-width: 1099px)");
  return (
    <nav className={`sidebar ${open ? "is-open" : ""}`} aria-label="Workflows" inert={isDrawer && !open}>
      <div className="brand">
        <span className="brand-name">StepBoard</span>
        <button className="icon-btn drawer-close" aria-label="Close workflow list" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="sidebar-actions">
        <button className="btn btn-primary" onClick={onCompose}>
          Describe a workflow
        </button>
        <button className="btn" onClick={onNew}>
          New blank workflow
        </button>
      </div>

      <button className={`nav-item ${view === "approvals" ? "is-current" : ""}`} onClick={onApprovals} aria-current={view === "approvals" ? "page" : undefined}>
        <span>Approvals</span>
        {pendingApprovals > 0 && <span className="count" aria-label={`${pendingApprovals} waiting`}>{pendingApprovals}</span>}
      </button>

      <h2 className="sidebar-heading">Workflows</h2>
      {loadError ? (
        <div className="sidebar-note">
          <p>Couldn't reach the StepBoard server: {loadError}</p>
          <button className="btn" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : workflows === null ? (
        <p className="sidebar-note" role="status">
          Loading workflows…
        </p>
      ) : workflows.length === 0 ? (
        <p className="sidebar-note">No workflows yet. Describe one in plain words, or start from a blank board.</p>
      ) : (
        <ul className="wf-list">
          {workflows.map((w) => (
            <li key={w.id}>
              <button className={`wf-item ${view === "board" && currentId === w.id ? "is-current" : ""}`} aria-current={view === "board" && currentId === w.id ? "page" : undefined} onClick={() => onOpen(w.id)}>
                <span className="wf-name">{w.name}</span>
                <span className="wf-meta">
                  {startsOn(w)}, {w.steps} steps
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <footer className="ai-status" role="status">
        {health === null
          ? "Checking the local model…"
          : health.ai.reachable
            ? `Local model: ${health.ai.defaultModel} on ${health.ai.provider}`
            : `No local model found (${health.ai.provider}). AI steps will fail until Ollama is running.`}
      </footer>
    </nav>
  );
}
