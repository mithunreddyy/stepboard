/**
 * Approvals inbox: every branch currently paused on a human decision, across all workflows.
 */
import { BlurFade } from "@/components/ui/blur-fade";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api.ts";
import { useLive } from "../lib/live.ts";
import { timeAgo } from "../lib/run-state.ts";
import type { Approval } from "../types.ts";
import { JsonView } from "./JsonView.tsx";

/** Props for the inbox. */
interface Props {
  onCountChange: (n: number) => void;
  openMenu: () => void;
}

/** One pending request with its comment box and decision buttons. */
function ApprovalCard({ a, onDone }: { a: Approval; onDone: (message: string) => void }) {
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  /** Sends the decision. */
  const decide = async (decision: "approve" | "reject") => {
    setBusy(true);
    try {
      await api.decide(a.runId, a.nodeId, decision, comment);
      onDone(decision === "approve" ? "Approved. The run continues." : "Rejected. The run follows the reject branch.");
    } catch (e) {
      onDone((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="approval">
      <header>
        <h3>{a.message}</h3>
        <p className="muted">
          {a.workflowName}, step {a.nodeId}, waiting since {timeAgo(a.createdAt)}
        </p>
      </header>
      {a.details !== null && <JsonView value={a.details} />}
      <div className="field">
        <label className="field-label" htmlFor={`c-${a.runId}-${a.nodeId}`}>
          Comment (optional)
        </label>
        <Input id={`c-${a.runId}-${a.nodeId}`} className="input" value={comment} onChange={(e) => setComment(e.target.value)} />
      </div>
      <div className="row">
        <Button variant="default" className="btn btn-primary" disabled={busy} onClick={() => void decide("approve")}>
          Approve
        </Button>
        <Button variant="outline" className="btn" disabled={busy} onClick={() => void decide("reject")}>
          Reject
        </Button>
      </div>
    </article>
  );
}

/** The inbox page. */
export function ApprovalsView({ onCountChange, openMenu }: Props) {
  const [items, setItems] = useState<Approval[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  /** Reloads pending approvals. */
  const load = useCallback(async () => {
    try {
      const list = await api.approvals("pending");
      setItems(list);
      onCountChange(list.length);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [onCountChange]);

  useEffect(() => {
    void load();
  }, [load]);

  // Any step that starts or stops waiting changes the inbox.
  useLive((m) => {
    if (m.kind === "resync" || (m.kind === "event" && (m.event.type === "step.waiting" || m.event.type === "step.resumed" || m.event.type === "run.completed"))) void load();
  });

  return (
    <section className="approvals-page">
      <header className="topbar">
        <Button variant="ghost" className="btn btn-quiet menu-btn" onClick={openMenu} aria-label="Open workflow list">
          Workflows
        </Button>
        <h1 className="page-title">Approvals</h1>
      </header>
      <div className="approvals-body">
        <BlurFade className="page-stack">
        {note && (
          <p className="note" role="status">
            {note}
          </p>
        )}
        {error ? (
          <div>
            <p className="issue issue-error">Couldn't load approvals: {error}</p>
            <Button variant="outline" className="btn" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        ) : items === null ? (
          <p role="status">Loading approvals…</p>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <p>Nothing is waiting for you. Runs that reach an Approval step pause here until someone decides.</p>
          </div>
        ) : (
          items.map((a) => (
            <ApprovalCard
              key={`${a.runId}:${a.nodeId}`}
              a={a}
              onDone={(m) => {
                setNote(m);
                void load();
              }}
            />
          ))
        )}
        </BlurFade>
      </div>
    </section>
  );
}
