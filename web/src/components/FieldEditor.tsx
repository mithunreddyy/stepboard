/**
 * Renders one config field from the step catalogue. One generic editor per field kind means
 * new step types get a working inspector without any UI code.
 */
import { useEffect, useState } from "react";
import type { CatalogField, Json, JsonObject, WorkflowSummary } from "../types.ts";

/** Props shared by every field editor. */
interface FieldProps {
  field: CatalogField;
  value: Json | undefined;
  onChange: (value: Json) => void;
  workflows: WorkflowSummary[];
  currentWorkflowId: string;
}

/** Shows JSON as editable text; commits on blur only when it parses, and flags errors inline. */
function JsonField({ value, onChange, id }: { value: Json | undefined; onChange: (v: Json) => void; id: string }) {
  const [text, setText] = useState(() => JSON.stringify(value ?? null, null, 2));
  const [error, setError] = useState<string | null>(null);
  // Re-sync when the value changes from outside (e.g. switching steps).
  useEffect(() => {
    setText(JSON.stringify(value ?? null, null, 2));
    setError(null);
  }, [JSON.stringify(value)]);
  return (
    <>
      <textarea
        id={id}
        className="input mono"
        rows={Math.min(14, Math.max(3, text.split("\n").length))}
        value={text}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          try {
            onChange(JSON.parse(text) as Json);
            setError(null);
          } catch (e) {
            setError(`Not valid JSON yet: ${(e as Error).message}`);
          }
        }}
      />
      {error && <p className="field-error">{error}</p>}
    </>
  );
}

/** Code editor: monospace textarea where Tab inserts two spaces instead of moving focus. */
function CodeField({ value, onChange, id }: { value: string; onChange: (v: string) => void; id: string }) {
  return (
    <textarea
      id={id}
      className="input mono code"
      rows={Math.min(18, Math.max(6, value.split("\n").length + 1))}
      value={value}
      spellCheck={false}
      onKeyDown={(e) => {
        if (e.key === "Tab" && !e.shiftKey) {
          e.preventDefault();
          const el = e.currentTarget;
          const { selectionStart: s, selectionEnd: end } = el;
          const next = `${value.slice(0, s)}  ${value.slice(end)}`;
          onChange(next);
          requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2));
        }
      }}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/** Editable list of AI Router branches (name + description rows). */
function BranchesField({ value, onChange }: { value: Json | undefined; onChange: (v: Json) => void }) {
  const rows = (Array.isArray(value) ? value : []) as JsonObject[];
  /** Replaces one row's field. */
  const set = (i: number, key: string, v: string) => onChange(rows.map((r, j) => (j === i ? { ...r, [key]: key === "name" ? v.replace(/[^\w-]/g, "_") : v } : r)));
  return (
    <div className="branches">
      {rows.map((r, i) => (
        <div className="branch-row" key={i}>
          <input className="input mono" aria-label={`Branch ${i + 1} name`} value={String(r.name ?? "")} onChange={(e) => set(i, "name", e.target.value)} placeholder="name" />
          <input className="input" aria-label={`Branch ${i + 1} description`} value={String(r.description ?? "")} onChange={(e) => set(i, "description", e.target.value)} placeholder="When to pick it" />
          <button className="icon-btn" title="Remove branch" aria-label="Remove branch" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <button className="btn btn-quiet" onClick={() => onChange([...rows, { name: `branch_${rows.length + 1}`, description: "" }])}>
        Add branch
      </button>
      <p className="field-help">The last branch is used when the model's answer doesn't match any name.</p>
    </div>
  );
}

/** Dispatches to the right editor for the field kind. */
export function FieldEditor({ field, value, onChange, workflows, currentWorkflowId }: FieldProps) {
  const id = `field-${field.key}`;
  let control: React.ReactNode;
  switch (field.kind) {
    case "boolean":
      return (
        <label className="check">
          <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
          <span>{field.label}</span>
        </label>
      );
    case "number":
      control = <input id={id} className="input" type="number" value={typeof value === "number" ? value : ""} onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))} />;
      break;
    case "select":
      control = (
        <select id={id} className="input" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
          {(field.options ?? []).map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
      );
      break;
    case "workflow":
      control = (
        <select id={id} className="input" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose a workflow…</option>
          {workflows
            .filter((w) => w.id !== currentWorkflowId)
            .map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
        </select>
      );
      break;
    case "textarea":
      control = <textarea id={id} className="input" rows={5} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
      break;
    case "code":
      control = <CodeField id={id} value={String(value ?? "")} onChange={onChange} />;
      break;
    case "json":
      control = <JsonField id={id} value={value} onChange={onChange} />;
      break;
    case "branches":
      control = <BranchesField value={value} onChange={onChange} />;
      break;
    default:
      control = <input id={id} className={`input ${field.template ? "mono" : ""}`} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
  }
  return (
    <div className="field">
      <label htmlFor={id} className="field-label">
        {field.label}
      </label>
      {control}
      {field.help && <p className="field-help">{field.help}</p>}
    </div>
  );
}
