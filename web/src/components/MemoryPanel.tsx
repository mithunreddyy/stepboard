/**
 * What a workflow remembers between runs, shown under Remember and Only new items steps.
 * Values are read-only here; Forget removes them so the next run starts without them.
 */
import { Button } from "@/components/ui/button";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api.ts";
import { useLive } from "../lib/live.ts";
import type { WorkflowMemory } from "../types.ts";
import { JsonView } from "./JsonView.tsx";

/** Statuses after which memory may have changed. */
const FINISHED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

interface Props {
  workflowId: string;
  stepId: string;
  stepType: "remember" | "only_new";
}

export function MemoryPanel({ workflowId, stepId, stepType }: Props) {
  const [data, setData] = useState<WorkflowMemory | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.memory(workflowId).then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [workflowId]);

  useEffect(load, [load]);
  useLive((m) => {
    if (m.kind === "resync" || (m.kind === "run" && m.run.workflowId === workflowId && FINISHED.has(m.run.status))) load();
  });

  /** Runs a Forget action, then shows the new state. */
  const forget = (action: Promise<unknown>) => action.then(load, (e: Error) => setError(e.message));

  if (error) return <p className="field-help danger-text">Could not load memory: {error}</p>;
  if (!data) return null;

  if (stepType === "only_new") {
    const count = data.seen.find((s) => s.stepId === stepId)?.count ?? 0;
    return (
      <section className="memory-panel" aria-label="Remembered items">
        <p>{count === 1 ? "1 item remembered." : `${count} items remembered.`} Items count once their run succeeds.</p>
        {count > 0 && (
          <Button variant="ghost" className="btn btn-quiet danger-text" onClick={() => forget(api.forgetSeen(workflowId, stepId))}>
            Forget all
          </Button>
        )}
      </section>
    );
  }

  return (
    <section className="memory-panel" aria-label="Remembered values">
      <h3 className="memory-title">Remembered by this workflow</h3>
      {data.memory.length === 0 ? (
        <p className="field-help">Nothing yet. Values appear here after a run reaches this step.</p>
      ) : (
        <ul className="memory-list">
          {data.memory.map((m) => (
            <li key={m.key} className="memory-row">
              <div className="memory-row-head">
                <code>{`memory.${m.key}`}</code>
                <Button variant="ghost" className="btn btn-quiet danger-text" aria-label={`Forget ${m.key}`} onClick={() => forget(api.forgetMemory(workflowId, m.key))}>
                  Forget
                </Button>
              </div>
              <JsonView value={m.value} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
