/**
 * Right-hand inspector for the selected step: name, generated form fields, retry/error policy,
 * caching, and validation problems.
 */
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import type { CatalogStep, Issue, Json, JsonObject, StepNode, TriggerStatus, WorkflowSummary } from "../types.ts";
import { FieldEditor } from "./FieldEditor.tsx";
import { MemoryPanel } from "./MemoryPanel.tsx";
import { TriggerPanel } from "./TriggerStatus.tsx";
import { ReadFileExtras, WorkflowFilesPanel } from "./WorkflowFiles.tsx";

/** Props for the inspector. */
interface Props {
  step: StepNode;
  def: CatalogStep | undefined;
  issues: Issue[];
  workflows: WorkflowSummary[];
  workflowId: string;
  onChange: (next: StepNode) => void;
  onDelete: () => void;
  triggerStatus: TriggerStatus | null;
  /** Library files the workflow links (graph.files). */
  linkedFiles: string[];
  onLinkedFiles: (next: string[]) => void;
}

/** Step types whose cache behaviour is controlled by their own `cache` config field. */
const CONFIG_CACHED = new Set(["llm", "ai_route", "http"]);
/** Pure step types that are memoised by default. */
const PURE = new Set(["transform", "code", "condition", "output"]);

/** Edits one step. Every change is applied immediately; the board autosaves. */
export function StepInspector({ step, def, issues, workflows, workflowId, onChange, onDelete, triggerStatus, linkedFiles, onLinkedFiles }: Props) {
  const mine = issues.filter((i) => i.nodeId === step.id);
  /** Updates one config key. */
  const setConfig = (key: string, value: Json) => onChange({ ...step, config: { ...step.config, [key]: value } as JsonObject });

  return (
    <div className="inspector-body">
      <div className="field">
        <label className="field-label" htmlFor="step-name">
          Name
        </label>
        <Input id="step-name" className="input input-title" value={step.name} onChange={(e) => onChange({ ...step, name: e.target.value })} />
        <p className="field-help">
          Other steps read this one as <code>{`{{ steps.${step.id} }}`}</code>
        </p>
      </div>
      {def && <p className="step-description">{def.description}</p>}
      {step.type === "trigger" && <TriggerPanel workflowId={workflowId} config={step.config} status={triggerStatus} />}

      {mine.length > 0 && (
        <ul className="issue-list">
          {mine.map((i, k) => (
            <li key={k} className={`issue issue-${i.level}`}>
              {i.message}
            </li>
          ))}
        </ul>
      )}

      {def?.fields.filter((f) => !f.when || Object.entries(f.when).every(([k, vals]) => vals.includes(String(step.config[k] ?? def.defaults[k] ?? "")))).map((f) => (
        <FieldEditor key={f.key} field={f} value={step.config[f.key] ?? f.fallback} onChange={(v) => setConfig(f.key, v)} workflows={workflows} currentWorkflowId={workflowId} linkedFiles={linkedFiles} />
      ))}
      {step.type === "read_file" && <ReadFileExtras step={step} onSchema={(s) => setConfig("schema", s)} />}
      {step.type === "trigger" && <WorkflowFilesPanel linked={linkedFiles} onChange={onLinkedFiles} />}

      {(step.type === "remember" || step.type === "only_new") && <MemoryPanel workflowId={workflowId} stepId={step.id} stepType={step.type} />}

      {def?.retryable && (
        <fieldset className="policy">
          <legend>When it fails</legend>
          <div className="policy-row">
            <label className="field-label" htmlFor="retry-attempts">
              Retries
            </label>
            <Input
              id="retry-attempts"
              className="input input-narrow"
              type="number"
              min={0}
              max={5}
              value={step.retry?.attempts ?? ""}
              placeholder="Auto"
              onChange={(e) => onChange({ ...step, retry: e.target.value === "" ? undefined : { attempts: Math.min(5, Math.max(0, Number(e.target.value) || 0)), backoffMs: step.retry?.backoffMs ?? 1000 } })}
            />
            <label className="field-label" htmlFor="retry-backoff">
              First wait (ms)
            </label>
            <Input
              id="retry-backoff"
              className="input input-narrow"
              type="number"
              min={100}
              step={100}
              value={step.retry?.backoffMs ?? 1000}
              onChange={(e) => onChange({ ...step, retry: { attempts: step.retry?.attempts ?? 2, backoffMs: Math.max(100, Number(e.target.value) || 1000) } })}
            />
          </div>
          <p className="field-help">Left on Auto, temporary failures (busy, server error, no connection) are retried twice.</p>
          <p className="field-help">Each retry waits twice as long as the one before, with a little randomness.</p>
          <label className="check">
            <Checkbox checked={step.onError === "continue"} onCheckedChange={(v) => onChange({ ...step, onError: v === true ? "continue" : "stop" })} />
            <span>
              Keep going on failure. The step outputs <code>{"{ error: { message } }"}</code> instead of stopping the run.
            </span>
          </label>
        </fieldset>
      )}

      {PURE.has(step.type) && (
        <label className="check">
          <Checkbox checked={step.cache !== false} onCheckedChange={(v) => onChange({ ...step, cache: v === true ? undefined : false })} />
          <span>Reuse the previous result when inputs are unchanged</span>
        </label>
      )}
      {CONFIG_CACHED.has(step.type) && <p className="field-help">Turn on caching above to replay identical calls for free.</p>}

      {step.type !== "trigger" && (
        <Button variant="destructive" className="btn btn-danger" onClick={onDelete}>
          Delete step
        </Button>
      )}
    </div>
  );
}
