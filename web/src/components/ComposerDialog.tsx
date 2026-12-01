/**
 * The Composer: describe a workflow in plain words, the model drafts it, the validator's
 * findings go back to the model until it is valid, and the result opens on the board.
 */
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { useState } from "react";
import { api } from "../api.ts";
import { useFileLibrary } from "./WorkflowFiles.tsx";
import type { ComposeResult, Health } from "../types.ts";
import { Dialog } from "./Dialog.tsx";

/** Props for the dialog. */
interface Props {
  open: boolean;
  health: Health | null;
  onClose: () => void;
  onCreated: (workflowId: string, result: ComposeResult) => void;
}

/** Starting points that exercise different step types. */
const IDEAS = [
  "When a webhook receives a support message, classify it as bug, billing or other. For bugs, draft a reply with AI and ask me to approve it before returning it.",
  "Fetch the GitHub repo given in the input, then summarise its description and star count in two sentences.",
  "Take a list of numbers from the input, compute the average with code, and branch on whether it is above 50.",
];

/** Composer modal. */
export function ComposerDialog({ open, health, onClose, onCreated }: Props) {
  const [text, setText] = useState("");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const library = useFileLibrary(open);

  /** Sends the description to the server and opens the result. */
  const compose = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.compose(text, model || undefined, picked);
      if (!result.workflow) throw new Error("The server did not save the workflow");
      onCreated(result.workflow.id, result);
      setText("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const models = health?.ai.models ?? [];
  const offline = health !== null && !health.ai.reachable;

  return (
    <Dialog
      open={open}
      title="Describe a workflow"
      onClose={() => !busy && onClose()}
      wide
      footer={
        <>
          <Button variant="ghost" className="btn btn-quiet" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="default" className="btn btn-primary" onClick={() => void compose()} disabled={busy || text.trim().length < 8 || offline}>
            {busy ? "Drafting…" : "Draft workflow"}
          </Button>
        </>
      }
    >
      <p className="field-help">
        Your AI model drafts the steps. StepBoard checks the draft, test-runs it on its sample input (live read-only requests included), and sends any problems back to the model, up to three times, before opening it on the board.
      </p>
      {offline && <p className="issue issue-error">No model is reachable. <a href="#/settings" onClick={onClose}>Add an API key in Settings</a>, or start Ollama and pull a model.</p>}
      <div className="field">
        <label htmlFor="compose-text" className="field-label">
          What should happen?
        </label>
        <Textarea id="compose-text" className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="When…, then…" disabled={busy} />
      </div>
      {library.files && library.files.length > 0 && (
        <fieldset className="workflow-checks">
          <legend className="field-label">Files to use</legend>
          {library.files.map((f) => (
            <label key={f.name} className="check">
              <Checkbox checked={picked.includes(f.name)} onCheckedChange={(v) => setPicked((p) => (v === true ? [...p, f.name] : p.filter((x) => x !== f.name)))} disabled={busy} />
              <span>
                <code>{f.name}</code> <span className="muted">{f.type.toUpperCase()}</span>
              </span>
            </label>
          ))}
          <p className="field-help">The model sees the start of each checked file, and the workflow is linked to them.</p>
        </fieldset>
      )}
      <div className="ideas">
        {IDEAS.map((idea) => (
          <Button variant="plain" key={idea} className="idea" onClick={() => setText(idea)} disabled={busy}>
            {idea}
          </Button>
        ))}
      </div>
      {models.length > 1 && (
        <div className="field">
          <label htmlFor="compose-model" className="field-label">
            Model
          </label>
          <NativeSelect id="compose-model" className="input" value={model} onChange={(e) => setModel(e.target.value)} disabled={busy}>
            <option value="">Default ({health?.ai.composerModel ?? health?.ai.defaultModel})</option>
            {models.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </NativeSelect>
        </div>
      )}
      {busy && (
        <p className="field-help" role="status">
          A draft takes up to a minute on a local model, longer when a repair round is needed.
        </p>
      )}
      {error && <p className="issue issue-error">{error}</p>}
    </Dialog>
  );
}
