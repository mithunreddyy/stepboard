/**
 * How a workflow starts, said in one sentence, plus the trigger's status and (for webhooks) the
 * secret URL controls. Times are formatted here so they show in the viewer's time zone.
 */
import { confirm } from "./Confirm.tsx";
import { Button } from "@/components/ui/button";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import type { JsonObject, TriggerStatus } from "../types.ts";

/** Local time, like 09:14. */
function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Local day and time, like Mon 16:30. */
function dayClock(iso: string): string {
  return new Date(iso).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** The host of a URL, or the URL itself when it doesn't parse. */
function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** One sentence for the card and the inspector. Errors win, because they need action. */
/** The trigger's status sentence, plus when a start was last skipped because a run was going. */
export function triggerSentence(status: TriggerStatus | null, config: JsonObject, workflowId: string): string {
  const base = baseSentence(status, config, workflowId);
  const skipped = status?.detail?.skippedAt;
  return typeof skipped === "string" ? `${base} Skipped at ${dayClock(skipped)}: a run was still going.` : base;
}

function baseSentence(status: TriggerStatus | null, config: JsonObject, workflowId: string): string {
  const kind = String(config.kind ?? "manual");
  if (status?.lastError) return status.lastError;
  switch (kind) {
    case "folder": {
      const where = `Watching ${String(config.path || "a folder")} for ${String(config.pattern || "*")}.`;
      return status?.lastCheckedAt ? `${where} Last checked ${clock(status.lastCheckedAt)}.` : where;
    }
    case "page": {
      const every = Math.max(5, Number(config.everyMinutes) || 30);
      const base = `Checking ${host(String(config.url || "a page"))} every ${every} min.`;
      return `${base} ${status?.lastFiredAt ? `Last change ${dayClock(status.lastFiredAt)}.` : "No change yet."}`;
    }
    case "schedule": {
      const next = status?.detail?.nextRun;
      const zone = typeof status?.detail?.timezone === "string" ? status.detail.timezone : String(config.timezone || "UTC");
      const mine = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const nextText = typeof next === "string" ? ` Next run ${dayClock(next)} (your time).` : "";
      if (config.scheduleType === "interval") {
        const n = Number(config.everyAmount) || 1;
        const unit = String(config.everyUnit || "hours");
        const every = `Runs every ${n === 1 ? unit.replace(/s$/, "") : `${n} ${unit}`}.`;
        return `${every}${nextText}`;
      }
      if (!nextText) return "Set a cron schedule to run this on a timer.";
      return `${nextText.trim()}${zone !== mine ? ` Schedule time zone: ${zone}.` : ""}`;
    }
    case "failure": {
      const base = "Runs when a watched workflow's automatic run fails.";
      return `${base} ${status?.lastFiredAt ? `Last ran ${dayClock(status.lastFiredAt)}.` : "Has not run yet."}`;
    }
    case "webhook":
      return `Starts on POST /hooks/${workflowId}.`;
    default:
      return "Starts when you press Run.";
  }
}

/** Create, rotate and remove the secret webhook URL. The full URL is shown only right after it is made. */
function HookSecret({ workflowId }: { workflowId: string }) {
  const [exists, setExists] = useState<boolean | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    api.hookSecret(workflowId).then((r) => setExists(r.exists), (e: Error) => setMessage(e.message));
  }, [workflowId]);

  /** Creates or rotates; a rotated URL stops the old one working at once. */
  const make = async () => {
    if (exists && !(await confirm("The current secret URL stops working right away.", "Rotate URL"))) return;
    try {
      const { url } = await api.createHookSecret(workflowId);
      setRevealed(`${window.location.origin}${url}`);
      setExists(true);
      setMessage(null);
    } catch (e) {
      setMessage((e as Error).message);
    }
  };

  const remove = async () => {
    if (!(await confirm("Anything that calls the secret URL will be refused.", "Remove URL"))) return;
    try {
      await api.deleteHookSecret(workflowId);
      setExists(false);
      setRevealed(null);
    } catch (e) {
      setMessage((e as Error).message);
    }
  };

  const copy = async () => {
    if (!revealed) return;
    try {
      await navigator.clipboard.writeText(revealed);
      setMessage("Copied. It won't be shown again.");
    } catch {
      setMessage("Couldn't copy; select the URL and copy it by hand.");
    }
  };

  return (
    <div className="field">
      <span className="field-label">Secret URL</span>
      <p className="field-help">For bookmarklets, browser extensions and phone shortcuts: anything that has the URL can start this workflow, from any site.</p>
      {revealed && (
        <div className="secret-url">
          <code>{revealed}</code>
          <Button variant="outline" className="btn" onClick={() => void copy()}>
            Copy
          </Button>
        </div>
      )}
      {exists === null ? (
        <p className="field-help" role="status">
          Checking…
        </p>
      ) : (
        <div className="row">
          <Button variant="outline" className="btn" onClick={() => void make()}>
            {exists ? "Rotate secret URL" : "Create secret URL"}
          </Button>
          {exists && (
            <Button variant="ghost" className="btn btn-quiet danger-text" onClick={() => void remove()}>
              Remove
            </Button>
          )}
        </div>
      )}
      {exists && !revealed && <p className="field-help">A secret URL is set. Rotate it to see a new one.</p>}
      {message && (
        <p className="field-help" role="status">
          {message}
        </p>
      )}
    </div>
  );
}

/** Status block at the top of the trigger step's inspector. */
export function TriggerPanel({ workflowId, config, status }: { workflowId: string; config: JsonObject; status: TriggerStatus | null }) {
  const sentence = triggerSentence(status, config, workflowId);
  return (
    <section className="trigger-panel">
      <p className={status?.lastError ? "field-error" : "field-help"} role="status">
        {sentence}
      </p>
      {config.kind === "webhook" && <HookSecret workflowId={workflowId} />}
    </section>
  );
}
