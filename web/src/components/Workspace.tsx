/**
 * One open workflow: the board with its floating controls, the step inspector on the right, and
 * the run console docked underneath (timeline, overview and the time-travel scrubber).
 *
 * State ownership: React Flow's node/edge arrays are the editing source of truth (they carry
 * measured sizes React Flow needs). The StepBoard graph is derived from them for saving, and run
 * overlays reach the cards through BoardContext so they never touch the node objects.
 */
import { Badge } from "@/components/ui/badge";
import { confirm } from "./Confirm.tsx";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import {
  MiniMap,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  useViewport,
  type Connection,
  type Edge as FlowEdge,
  type EdgeChangeset,
  type NodeChangeset,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type LiveMessage } from "../api.ts";
import { saveFile } from "../lib/files.ts";
import { VersionHistory } from "./VersionHistory.tsx";
import { ExplainDialog } from "./ExplainDialog.tsx";
import { TestsDialog } from "./TestsDialog.tsx";
import { createStep, edgeId, fromFlow, handlesFor, toFlow, uniqueStepId, type StepFlowNode } from "../lib/graph.ts";
import { useLive } from "../lib/live.ts";
import { useMediaQuery } from "../lib/media.ts";
import { edgeStates, foldRun, formatMs } from "../lib/run-state.ts";
import type { CatalogStep, Health, Insights, Issue, Json, RunDetail, RunEvent, RunSummary, StepNode, TriggerStatus, WorkflowDetail, WorkflowGraph, WorkflowSummary, JsonObject } from "../types.ts";
import { Dialog } from "./Dialog.tsx";
import { CloseIcon, FitIcon, MinusIcon, PlayIcon, PlusIcon, RedoIcon, UndoIcon } from "./Icons.tsx";
import { Menu } from "./Menu.tsx";
import { RUN_STATUS_TEXT, RunConsole } from "./RunConsole.tsx";
import { BoardContext, StepCard, type CardActions } from "./StepCard.tsx";
import { StepInspector } from "./StepInspector.tsx";

/** On a phone, stay readable and let the person pan rather than shrinking the graph to specks. */
const smallestZoom = () => (window.matchMedia("(max-width: 767px)").matches ? 0.55 : 0.15);

/** Props from the app shell. */
interface Props {
  workflowId: string;
  catalog: Map<string, CatalogStep>;
  workflows: WorkflowSummary[];
  onRenamed: () => void;
  onDeleted: () => void;
  onDuplicated: (id: string) => void;
  notify: (message: string) => void;
  openMenu: () => void;
  /** Server and model status; supplies the models offered in the Run dialog. */
  health: Health | null;
}

/** Card component registry for React Flow (module-level so it is referentially stable). */
const NODE_TYPES = { step: StepCard };

/** Save status shown next to the title. */
type SaveState = "saved" | "saving" | "unsaved" | "error";

/** Live messages seen recently, per run, so a run opened mid-flight misses nothing. */
type RecentLive = Map<string, { events: RunEvent[]; summary?: RunSummary }>;

/** Records a live message in the per-run buffer (keeps the 30 most recent runs). */
function remember(buf: RecentLive, m: LiveMessage): void {
  if (m.kind === "resync") return;
  const id = m.kind === "event" ? m.event.runId : m.run.id;
  const entry = buf.get(id) ?? { events: [] };
  if (m.kind === "event") entry.events.push(m.event);
  else entry.summary = m.run;
  buf.delete(id);
  buf.set(id, entry);
  if (buf.size > 30) buf.delete(buf.keys().next().value!);
}

/**
 * Merges buffered live messages into a freshly fetched run. Without this, events that arrive
 * while the fetch is in flight (common for runs that finish in under a second) are lost.
 */
function mergeLive(run: RunDetail, buf: RecentLive): RunDetail {
  const entry = buf.get(run.id);
  if (!entry) return run;
  const seen = new Set(run.events.map((e) => e.seq));
  const events = [...run.events, ...entry.events.filter((e) => !seen.has(e.seq))].sort((a, b) => a.seq - b.seq);
  // A fetched terminal status is final; otherwise the live summary is at least as fresh.
  const live = ["queued", "running", "waiting"].includes(run.status) && entry.summary ? entry.summary : {};
  return { ...run, ...live, events };
}

/** Category order for the "Add step" menu. */
const CATEGORY_ORDER = ["Data", "Logic", "AI", "Integration", "Human", "Flow"];

/** Settled board states kept for undo. */
const HISTORY_LIMIT = 100;

/** True when a key press belongs to a text field, whose own undo should win. */
function isTextTarget(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
}

/** Zoom out, level (click for 100%), zoom in and fit. Its own component so panning re-renders only it. */
function ZoomIsland() {
  const { zoom } = useViewport();
  const flow = useReactFlow();
  return (
    <div className="island island-zoom" role="toolbar" aria-label="Zoom">
      <Button variant="ghost" size="icon" className="icon-btn" aria-label="Zoom out" title="Zoom out" onClick={() => void flow.zoomOut({ duration: 150 })}>
        <MinusIcon />
      </Button>
      <Button variant="plain" className="zoom-level" aria-label={`Zoom ${Math.round(zoom * 100)}%, reset to 100%`} title="Reset to 100%" onClick={() => void flow.zoomTo(1, { duration: 150 })}>
        {Math.round(zoom * 100)}%
      </Button>
      <Button variant="ghost" size="icon" className="icon-btn" aria-label="Zoom in" title="Zoom in" onClick={() => void flow.zoomIn({ duration: 150 })}>
        <PlusIcon />
      </Button>
      <Button variant="ghost" size="icon" className="icon-btn" aria-label="Fit the board in view" title="Fit in view" onClick={() => void flow.fitView({ padding: "40px", minZoom: smallestZoom(), duration: 300 })}>
        <FitIcon />
      </Button>
    </div>
  );
}

/** The editor for one workflow. */
export function Workspace({ workflowId, catalog, workflows, onRenamed, onDeleted, onDuplicated, notify, openMenu, health }: Props) {
  const flow = useReactFlow<StepFlowNode, FlowEdge>();
  // On phones the inspector is a bottom sheet; while closed it is off-screen and must not take focus.
  const isPhone = useMediaQuery("(max-width: 767px)");
  // On desktop the inspector floats over the board and is hidden while closed; tablets keep it docked.
  const isDesktop = useMediaQuery("(min-width: 1100px)");
  const runsButton = useRef<HTMLButtonElement>(null);
  const [detail, setDetail] = useState<WorkflowDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nodes, setNodes] = useState<StepFlowNode[]>([]);
  const [edges, setEdges] = useState<FlowEdge[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [save, setSave] = useState<SaveState>("saved");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [consoleHeight, setConsoleHeight] = useState(300);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [run, setRun] = useState<RunDetail | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const [insights, setInsights] = useState<Insights | null>(null);
  const [triggerStatus, setTriggerStatus] = useState<TriggerStatus | null>(null);
  const [showCritical, setShowCritical] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [runDialog, setRunDialog] = useState(false);
  const [runInput, setRunInput] = useState("{}");
  const [runInputError, setRunInputError] = useState<string | null>(null);
  const [useCache, setUseCache] = useState(true);
  // "" = the server's default model. Kept while this workflow is open, so repeat runs reuse it.
  const [runModel, setRunModel] = useState("");
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [testsOpen, setTestsOpen] = useState(false);
  const [explaining, setExplaining] = useState<string | null>(null);
  const recent = useRef<RecentLive>(new Map());
  const version = useRef(0);
  const lastSaved = useRef("");
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Undo history: settled graph states as JSON, newest last. A restore is not a new edit.
  const past = useRef<string[]>([]);
  const future = useRef<string[]>([]);
  const restoring = useRef(false);
  const [, setHistoryTick] = useState(0);

  const selected = nodes.find((n) => n.selected)?.data.step ?? null;
  const selectedId = selected?.id ?? null;
  // Selecting a step (by mouse or keyboard) opens the inspector on it.
  useEffect(() => {
    if (selectedId) setSheetOpen(true);
  }, [selectedId]);

  /** Closes the inspector and returns focus to the selected card, or the Runs button. */
  const closeInspector = useCallback(() => {
    setSheetOpen(false);
    const card = selectedId ? document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(selectedId)}"]`) : null;
    (card ?? runsButton.current)?.focus();
  }, [selectedId]);
  /** The savable StepBoard graph, derived from the editing state. */
  // graph.files is not part of the canvas, so it is kept here and added back for saving.
  const [files, setFiles] = useState<string[] | undefined>(undefined);
  const graph = useMemo(() => {
    const g = fromFlow(nodes, edges);
    return files === undefined ? g : { ...g, files };
  }, [nodes, edges, files]);
  const trigger = graph.nodes.find((n) => n.type === "trigger");

  /** Loads the workflow and its run history. */
  const load = useCallback(async () => {
    try {
      const wf = await api.workflow(workflowId);
      const f = toFlow(wf.graph);
      setDetail(wf);
      setNodes(f.nodes);
      setEdges(f.edges);
      setFiles(wf.graph.files);
      setIssues(wf.issues);
      version.current = wf.version;
      lastSaved.current = JSON.stringify(wf.graph);
      past.current = [];
      future.current = [];
      setSave("saved");
      setLoadError(null);
      setRuns(await api.runs(workflowId));
      setInsights(await api.insights(workflowId).catch(() => null));
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [workflowId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Fit once the cards have been measured; the fitView prop can run before the layout settles.
  const measured = useNodesInitialized();
  const fitted = useRef(false);
  useEffect(() => {
    if (!measured || fitted.current) return;
    fitted.current = true;
    requestAnimationFrame(async () => {
      await flow.fitView({ padding: "40px", minZoom: smallestZoom() });
      // A graph too wide for a phone opens at its start, not its middle.
      if (!window.matchMedia("(max-width: 767px)").matches) return;
      const { x, y, zoom } = flow.getViewport();
      const left = Math.min(...flow.getNodes().map((n) => n.position.x));
      if (left * zoom + x < 16) void flow.setViewport({ x: 16 - left * zoom, y, zoom });
    });
  }, [measured, flow]);

  /** Persists the graph if it changed since the last save (optimistic concurrency on version). */
  const persist = useCallback(async () => {
    const text = JSON.stringify(graph);
    if (text === lastSaved.current) return setSave("saved");
    setSave("saving");
    try {
      const wf = await api.updateWorkflow(workflowId, { graph, expectedVersion: version.current });
      version.current = wf.version;
      lastSaved.current = text;
      setIssues(wf.issues);
      setSave("saved");
    } catch (e) {
      setSave("error");
      if (e instanceof ApiError && e.status === 409) {
        notify("This workflow changed in another tab. Reloaded the latest version.");
        void load();
      } else notify(`Couldn't save: ${(e as Error).message}`);
    }
  }, [graph, workflowId, notify, load]);

  const exportFile = async () => {
    try {
      await persist();
      const file = await api.exportWorkflow(workflowId);
      saveFile(`${file.name.replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "") || "workflow"}.json`, JSON.stringify(file, null, 2));
    } catch (e) {
      notify(`Couldn't export: ${(e as Error).message}`);
    }
  };

  const setEnabled = async (enabled: boolean) => {
    try {
      const wf = await api.updateWorkflow(workflowId, { enabled });
      setDetail(wf);
      notify(enabled ? "Trigger switched on." : "Trigger switched off.");
    } catch (e) {
      notify(`Couldn't change it: ${(e as Error).message}`);
    }
  };

  const restoreVersion = async (to: number) => {
    try {
      clearTimeout(saveTimer.current);
      await persist(); // what is on the board now is kept in the history too
      await api.restoreVersion(workflowId, to);
      setHistoryOpen(false);
      await load();
      notify(`Restored version ${to}.`);
    } catch (e) {
      notify(`Couldn't restore: ${(e as Error).message}`);
    }
  };

  // Debounced autosave whenever the derived graph changes.
  useEffect(() => {
    if (!detail) return;
    if (JSON.stringify(graph) === lastSaved.current) return;
    setSave("unsaved");
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void persist(), 600);
    return () => clearTimeout(saveTimer.current);
  }, [graph, detail, persist]);

  // Records a board state once edits settle, so a drag or a burst of typing is one undo step.
  const graphText = useMemo(() => JSON.stringify(graph), [graph]);
  const graphTextRef = useRef(graphText);
  graphTextRef.current = graphText;
  useEffect(() => {
    if (!detail) return;
    const t = setTimeout(() => {
      if (restoring.current) {
        restoring.current = false;
        past.current[past.current.length - 1] = graphText;
        return;
      }
      if (past.current.at(-1) === graphText) return;
      past.current.push(graphText);
      if (past.current.length > HISTORY_LIMIT) past.current.shift();
      future.current = [];
      setHistoryTick((n) => n + 1);
    }, 400);
    return () => clearTimeout(t);
  }, [graphText, detail]);

  /** Puts the board back to a recorded state. */
  const restore = useCallback((text: string) => {
    const g = JSON.parse(text) as WorkflowGraph;
    const f = toFlow(g);
    restoring.current = true;
    setNodes(f.nodes);
    setEdges(f.edges);
    setFiles(g.files);
    setHistoryTick((n) => n + 1);
  }, []);

  /** Steps back one settled state. An edit that hasn't settled yet counts as the latest one. */
  const undo = useCallback(() => {
    if (past.current.at(-1) !== graphTextRef.current) past.current.push(graphTextRef.current);
    if (past.current.length < 2) return;
    future.current.push(past.current.pop()!);
    restore(past.current.at(-1)!);
  }, [restore]);

  /** Re-applies the last undone state. */
  const redo = useCallback(() => {
    const next = future.current.pop();
    if (next === undefined) return;
    past.current.push(next);
    restore(next);
  }, [restore]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || isTextTarget(e.target)) return;
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) undo();
      else if ((key === "z" && e.shiftKey) || key === "y") redo();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  /** Opens a run in the console, fetching its journal. */
  const openRun = useCallback(
    async (id: string | null) => {
      setScrub(null);
      if (!id) return setRun(null);
      try {
        setRun(mergeLive(await api.run(id), recent.current));
        setConsoleOpen(true);
      } catch (e) {
        notify(`Couldn't open the run: ${(e as Error).message}`);
      }
    },
    [notify],
  );

  // Live updates: append journal events to the open run, refresh history rows.
  useLive((m) => {
    if (m.kind === "resync") {
      void api.runs(workflowId).then(setRuns).catch(() => undefined);
      if (run) void api.run(run.id).then((r) => setRun((cur) => (cur && cur.id === r.id ? r : cur))).catch(() => undefined);
      return;
    }
    remember(recent.current, m);
    if (m.kind === "event") {
      setRun((r) => (r && r.id === m.event.runId && !r.events.some((e) => e.seq === m.event.seq) ? { ...r, events: [...r.events, m.event] } : r));
    } else if (m.run.workflowId === workflowId) {
      setRuns((rs) => [m.run, ...rs.filter((r) => r.id !== m.run.id)].sort((a, b) => b.startedAt.localeCompare(a.startedAt)));
      setRun((r) => (r && r.id === m.run.id ? { ...r, ...m.run } : r));
      if (!["queued", "running", "waiting"].includes(m.run.status)) void api.insights(workflowId).then(setInsights).catch(() => undefined);
    }
  });

  /** Step views at the scrubber position (the whole journal when the scrubber is at the end). */
  const steps = useMemo(() => (run ? foldRun(run.events, scrub ?? Number.POSITIVE_INFINITY) : null), [run, scrub]);
  /** Live/dead/active state per wire for the overlay. */
  const edgeView = useMemo(() => (run && steps ? edgeStates(run.graph, steps) : null), [run, steps]);
  /** Steps on the slowest path, from learned durations. */
  const critical = useMemo(() => new Set(insights?.criticalPath ?? []), [insights]);
  /** Learned duration per step, shown on cards along the slowest path. */
  const weights = useMemo(() => new Map((insights?.steps ?? []).map((s) => [s.id, s.weightMs])), [insights]);

  // Edges get overlay classes; critical-path edges join consecutive path steps.
  const viewEdges = useMemo(() => {
    const path = insights?.criticalPath ?? [];
    return edges.map((e) => {
      const state = edgeView?.get(e.id);
      const onPath = showCritical && path.some((id, i) => id === e.source && path[i + 1] === e.target);
      return { ...e, animated: state === "active", className: [state ? `edge-${state}` : "", onPath ? "edge-critical" : ""].join(" ") };
    });
  }, [edges, edgeView, showCritical, insights]);


  // Folder and page triggers change state on the server's own timers, so the status is polled;
  // a save refreshes it at once so a new path or URL shows its first check quickly.
  useEffect(() => {
    let live = true;
    /** Fetches the status, ignoring failures (the card keeps its last sentence). */
    const load = () => void api.triggerStatus(workflowId).then((s) => live && setTriggerStatus(s), () => undefined);
    load();
    const again = setTimeout(load, 1500);
    const timer = setInterval(load, 10_000);
    return () => {
      live = false;
      clearTimeout(again);
      clearInterval(timer);
    };
  }, [workflowId, save === "saved"]);

  /** Applies React Flow changes (drag, select, delete, measure). */
  const onNodesChange = useCallback((changes: NodeChangeset<StepFlowNode>) => setNodes((ns) => changes.applyTo(ns)), []);
  /** Applies edge changes. */
  const onEdgesChange = useCallback((changes: EdgeChangeset<FlowEdge>) => setEdges((es) => changes.applyTo(es)), []);

  /** Adds an edge, replacing any existing edge between the same handle pair. */
  const onConnect = useCallback((c: Connection) => {
    setEdges((es) => [
      ...es.filter((e) => !(e.source === c.source && e.target === c.target && (e.sourceHandle ?? null) === (c.sourceHandle ?? null))),
      { id: edgeId(c.source, c.target, c.sourceHandle), source: c.source, target: c.target, sourceHandle: c.sourceHandle ?? null },
    ]);
  }, []);

  /** Blocks wires into the trigger and wires from a step to itself. */
  const isValidConnection = useCallback((c: FlowEdge | Connection) => c.source !== c.target && nodes.find((n) => n.id === c.target)?.data.step.type !== "trigger", [nodes]);

  /** Keeps the trigger from being deleted with the keyboard. */
  const onBeforeDelete = useCallback(async ({ nodes: ns, edges: es }: { nodes: StepFlowNode[]; edges: FlowEdge[] }) => {
    const keep = ns.filter((n) => n.data.step.type !== "trigger");
    if (keep.length === ns.length) return { nodes: ns, edges: es };
    notify("The trigger can't be deleted. Every workflow starts there.");
    // React Flow also queues the trigger's wires. Spare a wire only if it was not selected itself
    // and its other end survives too; a wire to a deleted step would dangle and block every run.
    const kept = new Set(ns.filter((n) => n.data.step.type === "trigger").map((n) => n.id));
    const gone = new Set(keep.map((n) => n.id));
    const spare = (e: FlowEdge) => !e.selected && (kept.has(e.source) || kept.has(e.target)) && !gone.has(e.source) && !gone.has(e.target);
    return { nodes: keep, edges: es.filter((e) => !spare(e)) };
  }, [notify]);

  /** Replaces the selected step's data (from the inspector). Drops edges whose branch vanished. */
  const updateStep = useCallback(
    (next: StepNode) => {
      const prev = nodes.find((n) => n.id === next.id)?.data.step;
      setNodes((ns) => ns.map((n) => (n.id === next.id ? { ...n, data: { step: next } } : n)));
      const handles = handlesFor(next, catalog);
      if (!handles) return;
      // Renaming a branch keeps its wires: match rows by position while the row count is unchanged.
      const names = (s: StepNode | undefined) => (Array.isArray(s?.config.branches) ? s.config.branches.map((b) => String((b as { name?: unknown })?.name ?? "")) : null);
      const before = names(prev);
      const after = names(next);
      if (before && after && before.length === after.length) {
        const renamed = new Map(before.map((b, i) => [b, after[i]!]));
        setEdges((es) => es.map((e) => (e.source === next.id && renamed.has(e.sourceHandle ?? "") ? { ...e, sourceHandle: renamed.get(e.sourceHandle ?? "")! } : e)));
        return;
      }
      setEdges((es) => es.filter((e) => e.source !== next.id || handles.includes(e.sourceHandle ?? "")));
    },
    [catalog, nodes],
  );

  /** Deletes a step and its wires. */
  const deleteStep = useCallback((id: string) => {
    setNodes((ns) => ns.filter((n) => n.id !== id));
    setEdges((es) => es.filter((e) => e.source !== id && e.target !== id));
  }, []);

  /** Drops a new step in the middle of the visible board and selects it. */
  const addStep = useCallback(
    (def: CatalogStep) => {
      const board = document.querySelector(".board")?.getBoundingClientRect();
      const center = board ? flow.screenToFlowPosition({ x: board.left + board.width / 2, y: board.top + board.height / 2 }) : { x: 200, y: 200 };
      const step = createStep(def, new Set(nodes.map((n) => n.id)), { x: Math.round(center.x - 110), y: Math.round(center.y - 50) });
      setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), { id: step.id, type: "step", position: step.position, data: { step }, selected: true }]);
      setAddOpen(false);
      setSheetOpen(true);
    },
    [flow, nodes],
  );

  /** Re-arranges the board with the server's layered layout. */
  const tidy = useCallback(async () => {
    try {
      const laid = await api.layout(graph);
      const pos = new Map(laid.nodes.map((n) => [n.id, n.position]));
      setNodes((ns) => ns.map((n) => ({ ...n, position: pos.get(n.id) ?? n.position })));
      requestAnimationFrame(() => void flow.fitView({ padding: "40px", minZoom: smallestZoom(), duration: 300 }));
    } catch (e) {
      notify(`Couldn't tidy the board: ${(e as Error).message}`);
    }
  }, [graph, flow, notify]);

  /** Opens the run dialog pre-filled with the trigger's sample input. */
  const openRunDialog = useCallback(() => {
    setRunInput(JSON.stringify(trigger?.config.sampleInput ?? {}, null, 2));
    setRunInputError(null);
    setRunDialog(true);
  }, [trigger]);

  /** Saves pending edits, then starts a run and opens it. */
  const startRun = useCallback(async () => {
    let input: Json;
    try {
      input = JSON.parse(runInput) as Json;
    } catch (e) {
      return setRunInputError(`The input isn't valid JSON: ${(e as Error).message}`);
    }
    clearTimeout(saveTimer.current);
    await persist();
    // Re-validate against what the server now holds; local `issues` may predate the last save.
    const fresh = (await api.workflow(workflowId)).issues;
    setIssues(fresh);
    if (fresh.some((i) => i.level === "error")) {
      setRunDialog(false);
      setIssuesOpen(true);
      return;
    }
    try {
      const r = await api.startRun(workflowId, input, useCache, runModel || null);
      setRunDialog(false);
      await openRun(r.id);
    } catch (e) {
      setRunInputError((e as Error).message);
    }
  }, [runInput, persist, workflowId, useCache, runModel, openRun]);

  /** Smart fork from a step of the open run. */
  const fork = useCallback(
    async (nodeId: string) => {
      if (!run) return;
      clearTimeout(saveTimer.current);
      await persist();
      try {
        const r = await api.forkRun(run.id, nodeId);
        notify(r.seededSteps.length ? `Re-running from ${nodeId}. Reused ${r.seededSteps.length} earlier results.` : `Re-running from ${nodeId}.`);
        await openRun(r.id);
      } catch (e) {
        notify(`Couldn't re-run: ${(e as Error).message}`);
      }
    },
    [run, persist, notify, openRun],
  );

  /** Saves a suggested change to one step, then runs the failed run again from there. */
  const applyFix = async (nodeId: string, values: JsonObject) => {
    setExplaining(null);
    try {
      clearTimeout(saveTimer.current);
      await persist();
      const next = { ...graph, nodes: graph.nodes.map((n) => (n.id === nodeId ? { ...n, config: { ...n.config, ...values } } : n)) };
      await api.updateWorkflow(workflowId, { graph: next, expectedVersion: version.current });
      await load();
    } catch (e) {
      notify(`Couldn't apply the change: ${(e as Error).message}`);
      return;
    }
    if (!run) return;
    try {
      const r = await api.forkRun(run.id, nodeId);
      notify(`Changed the step and re-running from ${nodeId}.`);
      await openRun(r.id);
    } catch (e) {
      notify(`Changed the step, but couldn't re-run: ${(e as Error).message}`);
    }
  };

  /** Approves or rejects a waiting step from the console, with the reviewer's comment. */
  const decide = useCallback(
    async (nodeId: string, decision: "approve" | "reject", comment: string) => {
      if (!run) return;
      try {
        await api.decide(run.id, nodeId, decision, comment.trim());
      } catch (e) {
        notify((e as Error).message);
      }
    },
    [run, notify],
  );

  /** Copies a step (config and name, not wires) beside the original and selects the copy. */
  const duplicate = useCallback((id: string) => {
    setNodes((ns) => {
      const src = ns.find((n) => n.id === id)?.data.step;
      if (!src) return ns;
      const name = `${src.name} copy`;
      const step: StepNode = { ...structuredClone(src), id: uniqueStepId(name, new Set(ns.map((n) => n.id))), name, position: { x: src.position.x + 32, y: src.position.y + 48 } };
      return [...ns.map((n) => ({ ...n, selected: false })), { id: step.id, type: "step", position: step.position, data: { step }, selected: true }];
    });
  }, []);

  /** Selects a step and pans the board to it. */
  const locate = useCallback(
    (id: string) => {
      setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === id })));
      const n = flow.getNode(id);
      if (!n) return;
      const w = n.measured?.width ?? 220;
      const h = n.measured?.height ?? 100;
      void flow.setCenter(n.position.x + w / 2, n.position.y + h / 2, { zoom: Math.max(flow.getZoom(), 0.9), duration: 300 });
    },
    [flow],
  );

  const runIsLive = !!run && ["queued", "running", "waiting"].includes(run.status);
  /** What the toolbar over a selected card offers; re-running needs a finished run. */
  const actions = useMemo<CardActions>(() => ({ duplicate, remove: deleteStep, fork: run && !runIsLive ? (id) => void fork(id) : null }), [duplicate, deleteStep, run, runIsLive, fork]);

  /** Everything the cards read through BoardContext, memoised so drags do not re-render them all. */
  const overlay = useMemo(() => ({ catalog, steps, issues, critical, showCritical, weights, trigger: triggerStatus, workflowId, actions }), [catalog, steps, issues, critical, showCritical, weights, triggerStatus, workflowId, actions]);
  /** Step views at the end of the journal, whatever the scrubber shows: approvals act on now. */
  const liveSteps = useMemo(() => (run ? (scrub === null ? steps : foldRun(run.events)) : null), [run, scrub, steps]);

  /** Renames the workflow (saved on blur). */
  const rename = useCallback(
    async (name: string) => {
      if (!detail || !name.trim() || name === detail.name) return;
      const wf = await api.updateWorkflow(workflowId, { name: name.trim() });
      setDetail((d) => (d ? { ...d, name: wf.name } : d));
      onRenamed();
    },
    [detail, workflowId, onRenamed],
  );

  /** Deletes the whole workflow after confirmation. */
  const remove = useCallback(async () => {
    if (!detail || !(await confirm(`Delete "${detail.name}" and all its runs? This can't be undone.`, "Delete workflow"))) return;
    await api.deleteWorkflow(workflowId);
    onDeleted();
  }, [detail, workflowId, onDeleted]);

  if (loadError)
    return (
      <div className="workspace-message">
        <p>Couldn't open this workflow: {loadError}</p>
        <Button variant="outline" className="btn" onClick={() => void load()}>
          Try again
        </Button>
      </div>
    );
  if (!detail)
    return (
      <div className="workspace-message" role="status">
        Opening workflow…
      </div>
    );

  const grouped = CATEGORY_ORDER.map((c) => ({ c, items: [...catalog.values()].filter((s) => s.category === c) })).filter((g) => g.items.length);
  // AI steps can sit in this workflow or in workflows its Map steps call.
  const usesModels = graph.nodes.some((n) => catalog.get(n.type)?.category === "AI" || n.type === "map");

  const errorCount = issues.filter((i) => i.level === "error").length;
  const warnCount = issues.length - errorCount;
  const canUndo = past.current.length > 1 || (past.current.length > 0 && past.current.at(-1) !== graphText);
  const canRedo = future.current.length > 0;
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

  /** Resizes the console from its top edge with the pointer or the arrow keys. */
  const resizeConsole = (next: number) => {
    const room = document.querySelector(".workspace-main")?.getBoundingClientRect().height ?? 800;
    setConsoleHeight(Math.round(Math.min(Math.max(next, 140), room - 160)));
  };

  return (
    <BoardContext.Provider value={overlay}>
      <div className="workspace">
        <div className="workspace-main">
          <div className="board-area">
            <div
              className="board"
              onKeyDownCapture={(e) => {
                // React Flow would read Escape as "deselect"; with the inspector open it means "close it".
                if (e.key === "Escape" && sheetOpen && (isPhone || isDesktop)) {
                  e.preventDefault();
                  e.stopPropagation();
                  closeInspector();
                }
              }}
            >
              <ReactFlow<StepFlowNode, FlowEdge>
                nodes={nodes}
                edges={viewEdges}
                nodeTypes={NODE_TYPES}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                isValidConnection={isValidConnection}
                onBeforeDelete={onBeforeDelete}
                onNodeClick={() => setSheetOpen(true)}
                deleteKeyCode={["Backspace", "Delete"]}
                fitView
                fitViewOptions={{ padding: "40px", minZoom: smallestZoom() }}
                minZoom={0.15}
              >
                <MiniMap pannable zoomable className="minimap" nodeColor="var(--mini-node)" maskColor="var(--mini-mask)" />
              </ReactFlow>

              <div className="board-top">
                <div className="island island-title">
                  <Button variant="ghost" className="btn btn-quiet menu-btn" onClick={openMenu} aria-label="Open workflow list">
                    Workflows
                  </Button>
                  <Input className="title-input" aria-label="Workflow name" defaultValue={detail.name} key={detail.name} onBlur={(e) => void rename(e.target.value)} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
                  <span className={`save-state save-${save}`} role="status">
                    {{ saved: `Saved, v${version.current}`, saving: "Saving…", unsaved: "Unsaved", error: "Not saved" }[save]}
                  </span>
                </div>
                <div className="island island-actions">
                  {issues.length > 0 && (
                    <Button variant="outline" className={`btn ${errorCount ? "btn-warn" : "btn-quiet"}`} onClick={() => setIssuesOpen(true)}>
                      {errorCount ? `${errorCount} ${errorCount === 1 ? "problem" : "problems"}` : `${warnCount} ${warnCount === 1 ? "note" : "notes"}`}
                    </Button>
                  )}
                  {run && !consoleOpen && (
                    <Button variant="plain" className={`run-chip status-${run.status}`} onClick={() => setConsoleOpen(true)} aria-label={`Open the console: run ${RUN_STATUS_TEXT[run.status]}`}>
                      <Badge variant="ghost" className={`pill pill-${run.status}`}>{RUN_STATUS_TEXT[run.status]}</Badge>
                    </Button>
                  )}
                  <Button variant="ghost" ref={runsButton} className={`btn btn-quiet runs-toggle ${consoleOpen ? "is-on" : ""}`} aria-pressed={consoleOpen} onClick={() => setConsoleOpen((v) => !v)}>
                    Runs{runs.length ? ` ${runs.length}` : ""}
                  </Button>
                  <Menu
                    label="More actions"
                    items={[
                      { label: "Tidy layout", onSelect: () => void tidy() },
                      { label: "Show slowest path", pressed: showCritical, onSelect: () => setShowCritical((v) => !v) },
                      { label: "Duplicate workflow", onSelect: async () => onDuplicated((await api.duplicateWorkflow(workflowId)).id) },
                      ...(trigger && trigger.config.kind && trigger.config.kind !== "manual" && detail ? [{ label: "Trigger switched on", pressed: detail.enabled, onSelect: () => void setEnabled(!detail.enabled) }] : []),
                      { label: "Tests", onSelect: () => setTestsOpen(true) },
                      { label: "Version history", onSelect: () => setHistoryOpen(true) },
                      { label: "Export workflow", onSelect: () => void exportFile() },
                      { label: "Delete workflow", danger: true, onSelect: () => void remove() },
                    ]}
                  />
                </div>
              </div>

              <div className="board-bottom">
                <ZoomIsland />
                <div className="island island-command" role="toolbar" aria-label="Board">
                  <Button variant="ghost" size="icon" className="icon-btn" aria-label="Undo" title={`Undo (${mod}Z)`} disabled={!canUndo} onClick={undo}>
                    <UndoIcon />
                  </Button>
                  <Button variant="ghost" size="icon" className="icon-btn" aria-label="Redo" title={`Redo (${mod}${mod === "⌘" ? "⇧Z" : "Y"})`} disabled={!canRedo} onClick={redo}>
                    <RedoIcon />
                  </Button>
                  <span className="island-rule" aria-hidden />
                  <Button variant="ghost" className="btn btn-quiet" onClick={() => setAddOpen(true)}>
                    <PlusIcon /> Add step
                  </Button>
                  <Button variant="default" className="btn btn-primary" onClick={openRunDialog}>
                    <PlayIcon size={14} /> Run
                  </Button>
                </div>
              </div>
            </div>

            <aside
              className={`inspector ${sheetOpen ? "is-open" : ""}`}
              aria-label="Inspector"
              inert={(isPhone || isDesktop) && !sheetOpen}
              onKeyDown={(e) => {
                if (e.key === "Escape" && (isPhone || isDesktop) && !(e.target instanceof HTMLTextAreaElement)) {
                  e.stopPropagation();
                  closeInspector();
                }
              }}
            >
              <div className="inspector-head">
                <h2>{selected ? (catalog.get(selected.type)?.label ?? "Step") : "Workflow"}</h2>
                <Button variant="ghost" size="icon" className="icon-btn sheet-close" aria-label="Close panel" onClick={closeInspector}>
                  <CloseIcon />
                </Button>
              </div>
              {selected ? (
                <StepInspector
                  key={selected.id}
                  step={selected}
                  def={catalog.get(selected.type)}
                  issues={issues}
                  workflows={workflows}
                  workflowId={workflowId}
                  onChange={updateStep}
                  triggerStatus={triggerStatus}
                  linkedFiles={files ?? []}
                  onLinkedFiles={setFiles}
                  onDelete={() => deleteStep(selected.id)}
                />
              ) : (
                <div className="inspector-body">
                  <h3 className="display-heading">No step selected</h3>
                  <p className="empty">Select a step on the board to edit it, or add one with Add step.</p>
                  {detail.description && <p className="step-description">{detail.description}</p>}
                  {insights && insights.steps.some((s) => s.learned) && (
                    <p className="field-help">
                      From past runs, a run takes about {formatMs(insights.estimatedMs)} along its slowest path. {insights.cache.hits} results have been reused from the cache so far.
                    </p>
                  )}
                  {trigger?.config.kind === "webhook" && (
                    <p className="field-help">
                      Webhook: <code>POST /hooks/{workflowId}</code>. Add <code>?wait=1</code> to get the output in the response.
                    </p>
                  )}
                </div>
              )}
            </aside>
          </div>

          {consoleOpen && (
            <div className="console-dock" style={{ "--console-h": `${consoleHeight}px` } as React.CSSProperties}>
              <div
                className="console-resize"
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize the console"
                aria-valuenow={consoleHeight}
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp") resizeConsole(consoleHeight + 40);
                  else if (e.key === "ArrowDown") resizeConsole(consoleHeight - 40);
                  else return;
                  e.preventDefault();
                }}
                onPointerDown={(e) => {
                  const startY = e.clientY;
                  const startH = consoleHeight;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const move = (m: PointerEvent) => resizeConsole(startH + startY - m.clientY);
                  const up = () => {
                    window.removeEventListener("pointermove", move);
                    window.removeEventListener("pointerup", up);
                  };
                  window.addEventListener("pointermove", move);
                  window.addEventListener("pointerup", up);
                }}
              />
              <RunConsole
                runs={runs}
                run={run}
                steps={steps}
                liveSteps={liveSteps}
                nodes={graph.nodes}
                selectedId={selectedId}
                scrub={scrub}
                onScrub={setScrub}
                onSelectRun={(id) => void openRun(id)}
                onSelectStep={(id) => setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === id })))}
                onLocate={locate}
                onFork={(id) => void fork(id)}
                onExplain={setExplaining}
                onCancel={() => run && void api.cancelRun(run.id).catch((e: Error) => notify(e.message))}
                onDecide={(id, d, c) => void decide(id, d, c)}
                onClose={() => {
                  setConsoleOpen(false);
                  runsButton.current?.focus();
                }}
              />
            </div>
          )}
          <nav className="sheet-bar" aria-label="Panels">
            <Button variant="outline" className="btn" onClick={() => setSheetOpen(true)}>
              Step
            </Button>
            <Button variant="outline" className="btn" onClick={() => setConsoleOpen(true)}>
              Runs
            </Button>
          </nav>
        </div>
      </div>

      <Dialog open={addOpen} title="Add a step" onClose={() => setAddOpen(false)} wide>
        <div className="palette">
          {grouped.map((g) => (
            <section key={g.c}>
              <h3>{g.c}</h3>
              <ul>
                {g.items.map((s) => (
                  <li key={s.type}>
                    <Button variant="plain" className="palette-item" onClick={() => addStep(s)}>
                      <strong>{s.label}</strong>
                      <span>{s.description}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </Dialog>

      <Dialog
        open={runDialog}
        title={`Run ${detail.name}`}
        onClose={() => setRunDialog(false)}
        footer={
          <>
            <Button variant="ghost" className="btn btn-quiet" onClick={() => setRunDialog(false)}>
              Cancel
            </Button>
            <Button variant="default" className="btn btn-primary" onClick={() => void startRun()}>
              Start run
            </Button>
          </>
        }
      >
        <div className="field">
          <label className="field-label" htmlFor="run-input">
            Input (available as <code>{"{{ input }}"}</code>)
          </label>
          <Textarea id="run-input" className="input mono" rows={8} value={runInput} onChange={(e) => setRunInput(e.target.value)} spellCheck={false} />
          {runInputError && <p className="field-error">{runInputError}</p>}
        </div>
        {usesModels && (
          <div className="field">
            <label className="field-label" htmlFor="run-model">
              Model for AI steps
            </label>
            <NativeSelect id="run-model" className="input" value={runModel} onChange={(e) => setRunModel(e.target.value)}>
              <option value="">Default ({health?.ai.defaultModel ?? "server default"})</option>
              {(health?.ai.models ?? []).filter((m) => m !== health?.ai.defaultModel).map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </NativeSelect>
            <p className="field-help">Applies to AI steps without their own model, including steps inside Map runs. Smaller models answer faster; larger ones follow instructions better.</p>
          </div>
        )}
        <label className="check">
          <Checkbox checked={useCache} onCheckedChange={(v) => setUseCache(v === true)} />
          <span>Reuse cached results for steps whose inputs haven't changed</span>
        </label>
      </Dialog>

      <ExplainDialog runId={run?.id ?? null} nodeId={explaining} onClose={() => setExplaining(null)} onApply={(id, values) => void applyFix(id, values)} />
      <TestsDialog open={testsOpen} workflowId={workflowId} runId={run?.status === "succeeded" && run.workflowId === workflowId ? run.id : null} onClose={() => setTestsOpen(false)} beforeRun={persist} />
      <VersionHistory open={historyOpen} workflowId={workflowId} onClose={() => setHistoryOpen(false)} onRestore={(v) => void restoreVersion(v)} />
      <Dialog open={issuesOpen} title="Before this can run" onClose={() => setIssuesOpen(false)}>
        <ul className="issue-list">
          {issues.map((i, k) => (
            <li key={k}>
              <Button variant="plain"
                className={`issue issue-${i.level} issue-btn`}
                onClick={() => {
                  if (i.nodeId) setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === i.nodeId })));
                  setSheetOpen(true);
                  setIssuesOpen(false);
                }}
              >
                {i.message}
              </Button>
            </li>
          ))}
        </ul>
      </Dialog>
    </BoardContext.Provider>
  );
}
