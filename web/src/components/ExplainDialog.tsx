/** The model's account of a failed step, and the changes it suggests, applied only on request. */
import { Button } from "@/components/ui/button";
import { useCallback, useEffect, useState } from "react";
import type { Explanation } from "../../../server/src/ai/explain.ts";
import { api } from "../api.ts";
import type { JsonObject } from "../types.ts";
import { Dialog } from "./Dialog.tsx";

interface Props {
  runId: string | null;
  /** The failed step being asked about; null keeps the dialog closed. */
  nodeId: string | null;
  onClose: () => void;
  onApply: (nodeId: string, values: JsonObject) => void;
}

const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

export function ExplainDialog({ runId, nodeId, onClose, onApply }: Props) {
  const [answer, setAnswer] = useState<Explanation | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ask = useCallback(() => {
    if (!runId || !nodeId) return;
    setAnswer(null);
    setError(null);
    api.explain(runId, nodeId).then(setAnswer, (e: Error) => setError(e.message));
  }, [runId, nodeId]);
  useEffect(ask, [ask]);

  return (
    <Dialog
      open={!!nodeId}
      title="Why did this fail?"
      onClose={onClose}
      wide
      footer={
        answer?.changes.length && nodeId ? (
          <Button onClick={() => onApply(nodeId, Object.fromEntries(answer.changes.map((c) => [c.key, c.after])))}>Apply and run again from this step</Button>
        ) : undefined
      }
    >
      {error ? (
        <div className="grid justify-items-start gap-2">
          <p className="issue issue-error" role="alert">
            {error}
          </p>
          <Button variant="outline" onClick={ask}>
            Try again
          </Button>
        </div>
      ) : !answer ? (
        <p className="muted" role="status">
          Asking your AI model…
        </p>
      ) : (
        <>
          <p className="break-words">{answer.explanation}</p>
          {answer.changes.length === 0 && <p className="muted">It suggests no change to this step's settings.</p>}
          {answer.careful && <p className="note">Read this change closely: it alters code or where data is sent, and the model was shown data that may come from outside.</p>}
          {answer.changes.map((c) => (
            <section key={c.key} className="grid min-w-0 gap-1">
              <h3 className="text-sm font-medium">{c.label}</h3>
              <p className="text-xs text-muted-foreground">Now</p>
              <pre className="json max-h-40 overflow-auto whitespace-pre-wrap break-words">{show(c.before)}</pre>
              <p className="text-xs text-muted-foreground">Suggested</p>
              <pre className="json max-h-60 overflow-auto whitespace-pre-wrap break-words">{show(c.after)}</pre>
            </section>
          ))}
          <p className="text-xs text-muted-foreground">Suggested by {answer.model}. Re-running repeats this step and those after it, including any that send or change things.</p>
        </>
      )}
    </Dialog>
  );
}
