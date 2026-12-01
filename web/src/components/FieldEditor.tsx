/**
 * Renders one config field from the step catalogue. One generic editor per field kind means
 * new step types get a working inspector without any UI code.
 */
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { useEffect, useState } from "react";
import type { CatalogField, Json, JsonObject, WorkflowSummary } from "../types.ts";

/** Props shared by every field editor. */
interface FieldProps {
  field: CatalogField;
  value: Json | undefined;
  onChange: (value: Json) => void;
  workflows: WorkflowSummary[];
  currentWorkflowId: string;
  /** Files the workflow links, for `workflowFile` fields. */
  linkedFiles?: string[];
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
      <Textarea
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
    <Textarea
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
          <Input className="input mono" aria-label={`Branch ${i + 1} name`} value={String(r.name ?? "")} onChange={(e) => set(i, "name", e.target.value)} placeholder="name" />
          <Input className="input" aria-label={`Branch ${i + 1} description`} value={String(r.description ?? "")} onChange={(e) => set(i, "description", e.target.value)} placeholder="When to pick it" />
          <Button variant="ghost" size="icon" className="icon-btn" title="Remove branch" aria-label="Remove branch" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            ×
          </Button>
        </div>
      ))}
      <Button variant="ghost" className="btn btn-quiet" onClick={() => onChange([...rows, { name: `branch_${rows.length + 1}`, description: "" }])}>
        Add branch
      </Button>
      <p className="field-help">The last branch is used when the model's answer doesn't match any name.</p>
    </div>
  );
}

/** The browser's own list of IANA time zones, as typing suggestions. */
function TimeZoneList({ id }: { id: string }) {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return (
    <datalist id={id}>
      {["UTC", ...zones.filter((z) => z !== "UTC")].map((z) => (
        <option key={z} value={z} />
      ))}
    </datalist>
  );
}

/** Dispatches to the right editor for the field kind. */
export function FieldEditor({ field, value, onChange, workflows, currentWorkflowId, linkedFiles = [] }: FieldProps) {
  const id = `field-${field.key}`;
  let control: React.ReactNode;
  switch (field.kind) {
    case "boolean":
      return (
        <label className="check">
          <Checkbox checked={value === true} onCheckedChange={(v) => onChange(v === true)} />
          <span>{field.label}</span>
        </label>
      );
    case "number":
      control = <Input id={id} className="input" type="number" value={typeof value === "number" ? value : ""} onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))} />;
      break;
    case "select":
      control = (
        <NativeSelect id={id} className="input" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
          {(field.options ?? []).map((o) => (
            <option key={o}>{o}</option>
          ))}
        </NativeSelect>
      );
      break;
    case "workflow":
      control = (
        <NativeSelect id={id} className="input" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose a workflow…</option>
          {workflows
            .filter((w) => w.id !== currentWorkflowId)
            .map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
        </NativeSelect>
      );
      break;
    case "workflowFile":
      control = linkedFiles.length ? (
        <NativeSelect id={id} className="input" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose a file…</option>
          {[...new Set([...linkedFiles, ...(value ? [String(value)] : [])])].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </NativeSelect>
      ) : (
        <p id={id} className="field-help">
          Link a file in the trigger step first.
        </p>
      );
      break;
    case "textarea":
      control = <Textarea id={id} className="input" rows={5} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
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
    case "workflows": {
      // None checked means every workflow, so a new workflow is watched without editing this one.
      const chosen = Array.isArray(value) ? value.map(String) : [];
      const toggle = (wid: string, on: boolean) => onChange(on ? [...chosen, wid] : chosen.filter((x) => x !== wid));
      const others = workflows.filter((w) => w.id !== currentWorkflowId);
      control = (
        <fieldset id={id} className="workflow-checks">
          <legend className="visually-hidden">{field.label}</legend>
          {others.length === 0 && <p className="field-help">No other workflows yet.</p>}
          {others.map((w) => (
            <label key={w.id} className="check">
              <Checkbox checked={chosen.includes(w.id)} onCheckedChange={(v) => toggle(w.id, v === true)} />
              <span>{w.name}</span>
            </label>
          ))}
          <p className="field-help">{chosen.length ? `Watching ${chosen.length} of ${others.length}.` : "None checked: watching every workflow."}</p>
        </fieldset>
      );
      break;
    }
    default:
      control = (
        <>
          <Input id={id} className={`input ${field.template ? "mono" : ""}`} value={String(value ?? "")} list={field.suggest ? `${id}-suggest` : undefined} onChange={(e) => onChange(e.target.value)} />
          {field.suggest === "timezones" && <TimeZoneList id={`${id}-suggest`} />}
        </>
      );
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
