/**
 * The run console, docked under the board. Editing lives in the inspector on the right; watching
 * a run lives here. With no run open it lists past runs. With one open it has two views:
 *
 * - Timeline: the journal as it happened, one row per event. Any row can move the replay
 *   scrubber to that moment, so the timeline doubles as the scrubber's tick marks. Steps waiting
 *   for a person are pinned above it as approval cards.
 * - Overview: each step's outcome, and the selected step's inputs, output and log with
 *   "Re-run from this step".
 */
import { formatCost, shortTokens, totalUsage } from "../../../server/src/engine/usage.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Slider } from "@/components/ui/slider";
import { useMemo, useState } from "react";
import { formatMs, timeAgo, type StepView } from "../lib/run-state.ts";
import type { Json, RunDetail, RunEvent, RunSummary, StepNode } from "../types.ts";
import { ChevronDownIcon, HistoryIcon, LocateIcon, RerunIcon, RewindIcon } from "./Icons.tsx";
import { JsonView } from "./JsonView.tsx";

/** Plain-language status names. */
export const RUN_STATUS_TEXT: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting for approval",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

/** Describes how a run was started. */
function origin(r: RunSummary): string {
  if (r.forkedFrom) return `Re-run from ${r.forkedFrom.nodeId}`;
  if (r.parentRunId) return "Child of a map step";
  return { manual: "Started by hand", webhook: "Webhook", schedule: "Schedule", fork: "Re-run", map: "Map child", check: "Test run" }[r.trigger] ?? r.trigger;
}

/** Clock time of an event, to the second. */
function clock(ts: string): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}

/** How one journal event reads in the timeline. `status` picks the glyph. */
interface Line {
  status: string;
  verb: string;
  meta?: string;
  replayed?: boolean;
  /** Expandable body: a label and the value under it. */
  body?: { label: string; value: Json | undefined };
}

/** Turns a journal event into a timeline line, or null for events the timeline leaves out. */
function describe(e: RunEvent): Line | null {
  const d = (e.data ?? {}) as Record<string, Json>;
  switch (e.type) {
    case "run.started":
      return { status: "pending", verb: "Run started" };
    case "run.completed": {
      const ok = d.status === "succeeded";
      return { status: ok ? "done" : "failed", verb: `Run ${String(d.status ?? "finished")}`, body: ok ? { label: "Result", value: d.output ?? undefined } : d.error ? { label: "Error", value: d.error } : undefined };
    }
    case "step.started":
      return { status: "running", verb: Number(d.attempt) > 1 ? `Started, attempt ${d.attempt}` : "Started", body: d.config === undefined || d.config === null ? undefined : { label: "Resolved inputs", value: d.config } };
    case "step.retry":
      return { status: "waiting", verb: `Retrying in ${formatMs(Number(d.delayMs))}`, body: { label: `Attempt ${d.attempt} failed`, value: d.error } };
    case "step.log":
      return { status: "pending", verb: String(d.message ?? "") };
    case "step.waiting":
      return { status: "waiting", verb: "Waiting for approval", body: d.message ? { label: "Message", value: d.message } : undefined };
    case "step.resumed":
      return { status: d.decision === "approve" ? "done" : "failed", verb: d.decision === "approve" ? "Approved" : "Rejected", meta: d.comment ? `“${String(d.comment)}”` : undefined };
    case "step.completed": {
      const replayed = d.cached === true || d.seeded === true;
      return {
        status: "done",
        replayed,
        verb: d.seeded ? "Reused from earlier run" : d.cached ? "Replayed from cache" : "Completed",
        meta: !replayed && typeof d.durationMs === "number" ? formatMs(d.durationMs) : undefined,
        body: { label: "Output", value: d.output ?? undefined },
      };
    }
    case "step.skipped":
      return { status: "skipped", verb: "Skipped: branch not taken" };
    case "step.failed":
      return { status: d.cancelled ? "cancelled" : "failed", verb: d.cancelled ? "Cancelled" : "Failed", body: d.error ? { label: "Error", value: d.error } : undefined };
    default:
      return null;
  }
}

/** Props for the console. */
interface Props {
  runs: RunSummary[];
  run: RunDetail | null;
  /** Step views at the scrubber position. */
  steps: Map<string, StepView> | null;
  /** Step views at the end of the journal: approvals act on the present, not the replay. */
  liveSteps: Map<string, StepView> | null;
  nodes: StepNode[];
  selectedId: string | null;
  scrub: number | null;
  onScrub: (seq: number | null) => void;
  onSelectRun: (id: string | null) => void;
  onSelectStep: (id: string) => void;
  onLocate: (id: string) => void;
  onFork: (nodeId: string) => void;
  onExplain: (nodeId: string) => void;
  onCancel: () => void;
  onDecide: (nodeId: string, decision: "approve" | "reject", comment: string) => void;
  onClose: () => void;
}

/** The docked console. */
export function RunConsole(p: Props) {
  const { run, runs } = p;
  const [view, setView] = useState<"timeline" | "overview">("timeline");
  const [historyOpen, setHistoryOpen] = useState(false);
  const live = !!run && ["queued", "running", "waiting"].includes(run.status);
  const maxSeq = run?.events.at(-1)?.seq ?? 0;
  const showList = !run || historyOpen;
  const spent = run ? totalUsage(run.events) : null;
  // A fan-out that stopped early didn't see all its child runs finish; the report has the full figure.
  const stoppedEarly = !!run && run.status !== "succeeded" && run.events.some((e) => e.data && "childUsage" in e.data);

  return (
    <section className="console" aria-label="Run console">
      <header className="console-head">
        {showList ? (
          <h2 className="console-title">Runs{runs.length ? <span className="muted"> {runs.length}</span> : null}</h2>
        ) : (
          <Tabs value={view} onValueChange={(v) => setView(v as "timeline" | "overview")}>
            <TabsList aria-label="Run views">
              <TabsTrigger value="timeline">Timeline</TabsTrigger>
              <TabsTrigger value="overview">Overview</TabsTrigger>
            </TabsList>
          </Tabs>
        )}
        {run && !showList && (
          <div className="console-run">
            <Badge variant="ghost" className={`pill pill-${run.status}`}>{RUN_STATUS_TEXT[run.status]}</Badge>
            <span className="muted console-origin">
              {origin(run)}, {timeAgo(run.startedAt)}
              {run.finishedAt ? `, took ${formatMs(new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime())}` : ""}
            </span>
            {spent && (
              <span className="muted console-usage">
                {stoppedEarly ? "At least " : ""}
                {shortTokens(spent)}
                {spent.cost === undefined ? "" : `, service's cost ${formatCost(spent)}`}
              </span>
            )}
          </div>
        )}
        {run && !showList && maxSeq > 1 && (
          <div className="console-scrub">
            <label htmlFor="scrub">Replay</label>
            <Slider id="scrub" className="w-28" aria-label="Replay" min={1} max={maxSeq} value={[p.scrub ?? maxSeq]} onValueChange={([v]) => p.onScrub(v! >= maxSeq ? null : v!)} />
            <span className="scrub-pos">{p.scrub === null ? (live ? "Live" : "End") : `${p.scrub} of ${maxSeq}`}</span>
          </div>
        )}
        <div className="console-actions">
          {run && (
            <Button variant="ghost" size="icon" className={`icon-btn ${historyOpen ? "is-on" : ""}`} aria-label={historyOpen ? "Back to this run" : "All runs"} aria-pressed={historyOpen} title={historyOpen ? "Back to this run" : "All runs"} onClick={() => setHistoryOpen((v) => !v)}>
              <HistoryIcon />
            </Button>
          )}
          {run && !showList && (live ? (
            <Button variant="outline" className="btn btn-cancel" onClick={p.onCancel}>
              Cancel run
            </Button>
          ) : (
            <Button asChild variant="ghost"><a href={`#/runs/${run.id}/report`}>
              Report
            </a></Button>
          ))}
          {run && !showList && (
            <Button variant="ghost" className="btn btn-quiet" onClick={() => p.onSelectRun(null)}>
              Hide run
            </Button>
          )}
          <Button variant="ghost" size="icon" className="icon-btn" aria-label="Close console" title="Close console" onClick={p.onClose}>
            <ChevronDownIcon />
          </Button>
        </div>
      </header>

      <div className="console-body" key={showList ? "list" : view}>
        {showList ? (
          <RunList
            runs={runs}
            current={run?.id ?? null}
            onPick={(id) => {
              setHistoryOpen(false);
              p.onSelectRun(id);
            }}
          />
        ) : view === "timeline" ? (
          <Timeline {...p} run={run!} maxSeq={maxSeq} />
        ) : (
          <Overview {...p} run={run!} live={live} />
        )}
      </div>
    </section>
  );
}

/** Past runs, newest first. */
function RunList({ runs, current, onPick }: { runs: RunSummary[]; current: string | null; onPick: (id: string) => void }) {
  if (runs.length === 0) return <p className="empty console-empty">No runs yet. Press Run to try this workflow with its sample input.</p>;
  return (
    <ul className="run-list">
      {runs.map((r) => (
        <li key={r.id}>
          <Button variant="plain" className={`run-row ${r.id === current ? "is-current" : ""}`} onClick={() => onPick(r.id)}>
            <Badge variant="ghost" className={`pill pill-${r.status}`}>{RUN_STATUS_TEXT[r.status]}</Badge>
            <span className="run-row-main">{origin(r)}</span>
            <span className="run-row-time">{timeAgo(r.startedAt)}</span>
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** Approval cards and the event-by-event journal. */
function Timeline({ run, nodes, liveSteps, scrub, maxSeq, onScrub, onLocate, onDecide }: Props & { run: RunDetail; maxSeq: number }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [comments, setComments] = useState<Record<string, string>>({});
  const names = useMemo(() => new Map(nodes.map((n) => [n.id, n.name])), [nodes]);
  const lines = useMemo(() => run.events.map((e) => ({ e, line: describe(e) })).filter((x): x is { e: RunEvent; line: Line } => x.line !== null), [run.events]);
  const at = scrub ?? maxSeq;

  // Waiting steps, with when they started waiting, from the full journal.
  const waiting = [...(liveSteps ?? new Map<string, StepView>())].filter(([, v]) => v.status === "waiting").map(([id, v]) => ({ id, v, since: run.events.findLast((e) => e.type === "step.waiting" && e.nodeId === id)?.ts }));

  /** Opens or closes one row's body. */
  const toggle = (seq: number) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(seq)) n.delete(seq);
      else n.add(seq);
      return n;
    });

  return (
    <div className="timeline-wrap">
      {run.error && <p className="issue issue-error">{run.error}</p>}
      {waiting.map(({ id, v, since }) => (
        <div key={id} className="approval-card" role="group" aria-label={`Approval for ${names.get(id) ?? id}`}>
          <div className="approval-head">
            <span className="status-waiting approval-glyph" aria-hidden>
              <span className="status-dot" />
            </span>
            <div>
              <p className="approval-message">{v.waitingMessage || `${names.get(id) ?? id} is waiting for a decision.`}</p>
              <p className="muted approval-since">
                {names.get(id) ?? id}
                {since ? `, waiting since ${clock(since)}` : ""}
              </p>
            </div>
          </div>
          <label className="field-label" htmlFor={`comment-${id}`}>
            Comment (optional)
          </label>
          <Textarea id={`comment-${id}`} className="input" rows={2} value={comments[id] ?? ""} onChange={(e) => setComments((c) => ({ ...c, [id]: e.target.value }))} placeholder="The step receives this with the decision" />
          <div className="row">
            <Button variant="default" className="btn btn-primary" onClick={() => onDecide(id, "approve", comments[id] ?? "")}>
              Approve
            </Button>
            <Button variant="outline" className="btn btn-cancel" onClick={() => onDecide(id, "reject", comments[id] ?? "")}>
              Reject
            </Button>
            <Button variant="ghost" className="btn btn-quiet" onClick={() => onLocate(id)}>
              <LocateIcon /> Show on board
            </Button>
          </div>
        </div>
      ))}

      <ol className="journal">
        {lines.map(({ e, line }) => {
          const name = e.nodeId ? (names.get(e.nodeId) ?? e.nodeId) : null;
          const expanded = open.has(e.seq);
          const isLog = e.type === "step.log";
          return (
            <li key={e.seq} className={`journal-row ${e.seq > at ? "is-future" : ""} ${e.seq === at && scrub !== null ? "is-here" : ""}`}>
              <div className="journal-line">
                <time className="journal-time" dateTime={e.ts}>
                  {clock(e.ts)}
                </time>
                <span className={`journal-glyph status-${line.status} ${line.replayed ? "is-replayed" : ""}`} aria-hidden>
                  <span className="status-dot" />
                </span>
                {line.body ? (
                  <Button variant="plain" className="journal-text" aria-expanded={expanded} onClick={() => toggle(e.seq)}>
                    {name && <strong>{name}</strong>} <span className="muted">{line.verb}</span>
                    <ChevronDownIcon size={14} />
                  </Button>
                ) : (
                  <span className={`journal-text ${isLog ? "is-log" : ""}`}>
                    {name && <strong>{name}</strong>} <span className={isLog ? "mono" : "muted"}>{line.verb}</span>
                  </span>
                )}
                {line.meta && <span className="journal-meta">{line.meta}</span>}
                <span className="journal-tools">
                  {e.nodeId && (
                    <Button variant="ghost" size="icon" className="icon-btn" aria-label={`Show ${name} on the board`} title="Show on board" onClick={() => onLocate(e.nodeId!)}>
                      <LocateIcon />
                    </Button>
                  )}
                  <Button variant="ghost" size="icon" className="icon-btn" aria-label={`Replay the board to ${clock(e.ts)}`} title="Replay the board to this moment" onClick={() => onScrub(e.seq >= maxSeq ? null : e.seq)}>
                    <RewindIcon />
                  </Button>
                </span>
              </div>
              {expanded && line.body && (
                <div className="journal-body">
                  <p className="journal-label">{line.body.label}</p>
                  <JsonView value={line.body.value} empty="Nothing" />
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Every step's outcome, plus the selected step (or the run's result) beside it. */
function Overview({ run, nodes, steps, selectedId, live, onSelectStep, onFork, onExplain }: Props & { run: RunDetail; live: boolean }) {
  // Steps in the order they first appear in the journal.
  const order = useMemo(() => {
    const seen: string[] = [];
    for (const e of run.events) if (e.nodeId && !seen.includes(e.nodeId)) seen.push(e.nodeId);
    return seen;
  }, [run.events]);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const selected = selectedId ? byId.get(selectedId) : undefined;
  const view = selectedId ? steps?.get(selectedId) : undefined;

  return (
    <div className="overview">
      <ol className="overview-steps">
        {order.map((id) => {
          const v = steps?.get(id);
          if (!v || v.status === "pending") return null;
          return (
            <li key={id}>
              <Button variant="plain" className={`timeline-row status-${v.status} ${v.cached || v.seeded ? "is-replayed" : ""} ${selectedId === id ? "is-current" : ""}`} onClick={() => onSelectStep(id)}>
                <span className="status-dot" aria-hidden />
                <span className="timeline-name">{byId.get(id)?.name ?? id}</span>
                <span className="timeline-meta">{v.status === "done" ? (v.cached ? "cache" : v.seeded ? "reused" : formatMs(v.durationMs)) : v.status}</span>
              </Button>
            </li>
          );
        })}
      </ol>
      <div className="overview-detail">
        {selected && view ? (
          <>
            <div className="overview-detail-head">
              <h3>{selected.name}</h3>
              {!live && selected.type !== "trigger" && (
                <Button variant="outline" className="btn" onClick={() => onFork(selected.id)} title="Reuses every unaffected result and runs this step and everything after it again, with your latest edits">
                  <RerunIcon /> Re-run from this step
                </Button>
              )}
            </div>
            {view.error && <p className="issue issue-error">{view.error}</p>}
            {view.status === "failed" && !live && (
              <Button variant="outline" className="btn justify-self-start" onClick={() => onExplain(selected.id)} title="Sends this step's settings, its error and what it was given to your AI model">
                Why did this fail?
              </Button>
            )}
            {view.config !== undefined && view.config !== null && (
              <>
                <h4>Resolved inputs</h4>
                <JsonView value={view.config} />
              </>
            )}
            <h4>Output</h4>
            <JsonView value={view.output} empty={view.status === "skipped" ? "Skipped, so no output" : "No output yet"} />
            {view.logs.length > 0 && (
              <>
                <h4>Log</h4>
                <pre className="json log">{view.logs.join("\n")}</pre>
              </>
            )}
          </>
        ) : (
          <>
            <p className="muted run-model">AI model: {run.model ?? "server default"}. Select a step for its inputs and output.</p>
            {run.error && <p className="issue issue-error">{run.error}</p>}
            <h4>Result</h4>
            <JsonView value={run.output ?? undefined} empty={live ? "Still running" : "This run produced no result"} />
            <h4>Input</h4>
            <JsonView value={run.input} />
          </>
        )}
      </div>
    </div>
  );
}
