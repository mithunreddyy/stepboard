/** Earlier states of a workflow, what changed since each, and a way back to one. */
import { Button } from "@/components/ui/button";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import type { WorkflowVersion } from "../types.ts";
import { Dialog } from "./Dialog.tsx";

interface Props {
  open: boolean;
  workflowId: string;
  onClose: () => void;
  onRestore: (version: number) => void;
}

/** "Changed Fetch, Score. Added Notify." for the changes made after a version. */
function since(v: WorkflowVersion): string {
  const parts = [v.changed.length && `changed ${v.changed.join(", ")}`, v.added.length && `added ${v.added.join(", ")}`, v.removed.length && `removed ${v.removed.join(", ")}`, v.rewired && "rewired steps"].filter(Boolean);
  return parts.length ? `Since then: ${parts.join("; ")}` : "Same steps as now";
}

export function VersionHistory({ open, workflowId, onClose, onRestore }: Props) {
  const [versions, setVersions] = useState<WorkflowVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setVersions(null);
    setError(null);
    api.versions(workflowId).then(setVersions, (e: Error) => setError(e.message));
  }, [open, workflowId]);

  return (
    <Dialog open={open} title="Version history" onClose={onClose}>
      {error ? (
        <p className="note" role="alert">
          {error}
        </p>
      ) : versions === null ? (
        <p className="muted" role="status">
          Loading…
        </p>
      ) : versions.length === 0 ? (
        <p className="muted">No earlier versions yet. One is kept before each stretch of editing.</p>
      ) : (
        <ul className="grid divide-y">
          {versions.map((v) => (
            <li key={v.version} className="flex items-start gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  v{v.version} <span className="font-normal text-muted-foreground">{new Date(v.savedAt).toLocaleString()}, {v.steps} steps</span>
                </p>
                <p className="break-words text-sm text-muted-foreground">{since(v)}</p>
              </div>
              <Button variant="outline" size="sm" className="max-md:min-h-11 pointer-coarse:min-h-11" aria-label={`Restore version ${v.version}`} onClick={() => onRestore(v.version)}>
                Restore
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
