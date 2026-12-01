/**
 * Files in the inspector: the trigger step's "Files this workflow uses" checklist, and the Read
 * file step's Draft fields button and CSV/JSON note.
 */
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import type { FileSummary, Json, StepNode } from "../types.ts";

/** The library, loaded on mount and whenever `reload` changes; null while loading. */
export function useFileLibrary(reload: unknown = 0): { files: FileSummary[] | null; error: string | null } {
  const [files, setFiles] = useState<FileSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .files()
      .then((f) => live && setFiles(f))
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [reload]);
  return { files, error };
}

/** Checklist of library files this workflow links. */
export function WorkflowFilesPanel({ linked, onChange }: { linked: string[]; onChange: (next: string[]) => void }) {
  const { files, error } = useFileLibrary();
  const missing = linked.filter((n) => files && !files.some((f) => f.name === n));
  return (
    <fieldset className="workflow-checks">
      <legend className="field-label">Files this workflow uses</legend>
      {error && <p className="issue issue-error">Couldn't load files: {error}</p>}
      {files === null && !error && <p className="field-help">Loading files…</p>}
      {files?.length === 0 && <p className="field-help">The library is empty.</p>}
      {files?.map((f) => (
        <label key={f.name} className="check">
          <Checkbox checked={linked.includes(f.name)} onCheckedChange={(v) => onChange(v === true ? [...linked, f.name] : linked.filter((x) => x !== f.name))} />
          <span>
            <code>{f.name}</code> <span className="muted">{f.type.toUpperCase()}</span>
          </span>
        </label>
      ))}
      {missing.map((n) => (
        <label key={n} className="check">
          <Checkbox checked onCheckedChange={() => onChange(linked.filter((x) => x !== n))} />
          <span>
            <code>{n}</code> <span className="issue-error">not in the library</span>
          </span>
        </label>
      ))}
      <p className="field-help">
        Steps read a linked file as <code>{"{{ files.name.text }}"}</code>. A run keeps the version it started with. <a href="#/files">Manage files</a>
      </p>
    </fieldset>
  );
}

/** Read file helpers: a note for CSV/JSON files, and drafting Fields from the description. */
export function ReadFileExtras({ step, onSchema }: { step: StepNode; onSchema: (schema: Json) => void }) {
  const { files } = useFileLibrary();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const name = String(step.config.file ?? "");
  const type = files?.find((f) => f.name === name)?.type;
  const describe = String(step.config.describe ?? "").trim();

  if (type === "csv" || type === "json") return <p className="field-help">CSV and JSON files are read as data; the description and fields are not used.</p>;

  const draft = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const { schema } = await api.draftSchema(describe, name || undefined, String(step.config.model ?? "") || undefined);
      onSchema(schema);
      setMessage("Drafted the fields below. Check them, then edit any that are wrong.");
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field">
      <Button variant="outline" className="btn" onClick={() => void draft()} disabled={busy || !describe}>
        {busy ? "Drafting…" : "Draft fields from description"}
      </Button>
      <p className="field-help" role="status">
        {message ?? (describe ? "Your AI model proposes the fields once; every run then asks for exactly those." : "Write what to get out of the file first.")}
      </p>
    </div>
  );
}
