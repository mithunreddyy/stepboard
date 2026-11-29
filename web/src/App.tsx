/**
 * App shell: loads the catalogue, workflow list and AI health; routes between the board and the
 * approvals inbox via the URL hash so views survive a reload and the back button works.
 */
import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "./api.ts";
import { ApprovalsView } from "./components/ApprovalsView.tsx";
import { ComposerDialog } from "./components/ComposerDialog.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { Workspace } from "./components/Workspace.tsx";
import { useLive } from "./lib/live.ts";
import type { CatalogStep, Health, WorkflowSummary } from "./types.ts";

/** Parsed hash route. */
type Route = { view: "board"; id: string | null } | { view: "approvals" };

/** Reads the current route from `#/w/<id>` or `#/approvals`. */
function readRoute(): Route {
  const h = window.location.hash;
  if (h.startsWith("#/approvals")) return { view: "approvals" };
  const m = /^#\/w\/([\w-]+)/.exec(h);
  return { view: "board", id: m ? m[1]! : null };
}

/** The application root. */
export function App() {
  const [catalog, setCatalog] = useState<Map<string, CatalogStep>>(new Map());
  const [workflows, setWorkflows] = useState<WorkflowSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [route, setRoute] = useState<Route>(readRoute);
  const [drawer, setDrawer] = useState(false);
  const [composer, setComposer] = useState(false);
  const [pending, setPending] = useState(0);
  const [toast, setToast] = useState<string | null>(null);

  /** Shows a short status message for a few seconds. */
  const notify = useCallback((m: string) => {
    setToast(m);
    window.setTimeout(() => setToast((t) => (t === m ? null : t)), 5000);
  }, []);

  /** Loads the step catalogue and workflow list. */
  const loadAll = useCallback(async () => {
    try {
      const [steps, wfs] = await Promise.all([api.steps(), api.workflows()]);
      setCatalog(new Map(steps.map((s) => [s.type, s])));
      setWorkflows(wfs);
      setLoadError(null);
      api.health().then(setHealth).catch(() => undefined);
      api.approvals("pending").then((a) => setPending(a.length)).catch(() => undefined);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    /** Syncs state with back/forward navigation. */
    const onHash = () => setRoute(readRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [loadAll]);

  // Keep the inbox badge current while on the board.
  useLive((m) => {
    if (m.kind === "resync" || (m.kind === "event" && (m.event.type === "step.waiting" || m.event.type === "step.resumed" || m.event.type === "run.completed"))) {
      api.approvals("pending").then((a) => setPending(a.length)).catch(() => undefined);
    }
  });

  /** Navigates to a workflow. */
  const openWorkflow = useCallback((id: string) => {
    window.location.hash = `#/w/${id}`;
    setDrawer(false);
  }, []);

  // With no workflow chosen, open the most recently edited one.
  const currentId = route.view === "board" ? route.id ?? workflows?.[0]?.id ?? null : null;

  /** Creates a blank workflow and opens it. */
  const createBlank = useCallback(async () => {
    try {
      const wf = await api.createWorkflow({ name: "Untitled workflow" });
      await loadAll();
      openWorkflow(wf.id);
    } catch (e) {
      notify(`Couldn't create a workflow: ${(e as Error).message}`);
    }
  }, [loadAll, openWorkflow, notify]);

  /** Re-reads the list after a rename, without reloading the catalogue. */
  const refreshList = useCallback(() => void api.workflows().then(setWorkflows), []);
  /** Stable setter so the inbox effect does not resubscribe every render. */
  const setPendingStable = useCallback((n: number) => setPending(n), []);
  const ready = catalog.size > 0;

  /** The routed main view; ReactFlowProvider is keyed by workflow so each board starts fresh. */
  const main = useMemo(() => {
    if (route.view === "approvals") return <ApprovalsView onCountChange={setPendingStable} openMenu={() => setDrawer(true)} />;
    if (!ready || !currentId)
      return (
        <div className="workspace-message">
          {loadError ? "The board needs the StepBoard server. Start it with npm run dev." : workflows?.length === 0 ? "Describe a workflow or start a blank one from the left." : "Loading…"}
        </div>
      );
    return (
      <ReactFlowProvider key={currentId}>
        <Workspace
          workflowId={currentId}
          catalog={catalog}
          workflows={workflows ?? []}
          onRenamed={refreshList}
          onDeleted={() => {
            window.location.hash = "";
            void loadAll();
          }}
          onDuplicated={(id) => {
            void loadAll();
            openWorkflow(id);
          }}
          notify={notify}
          openMenu={() => setDrawer(true)}
          health={health}
        />
      </ReactFlowProvider>
    );
  }, [route, ready, currentId, catalog, workflows, loadError, refreshList, loadAll, openWorkflow, notify, setPendingStable, health]);

  return (
    <div className="app">
      <Sidebar
        workflows={workflows}
        loadError={loadError}
        currentId={currentId}
        view={route.view}
        pendingApprovals={pending}
        health={health}
        open={drawer}
        onClose={() => setDrawer(false)}
        onOpen={openWorkflow}
        onApprovals={() => {
          window.location.hash = "#/approvals";
          setDrawer(false);
        }}
        onNew={() => void createBlank()}
        onCompose={() => {
          setDrawer(false);
          setComposer(true);
        }}
        onRetry={() => void loadAll()}
      />
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} aria-hidden />}
      <main className="main">{main}</main>
      <ComposerDialog
        open={composer}
        health={health}
        onClose={() => setComposer(false)}
        onCreated={(id, result) => {
          setComposer(false);
          const rounds = result.attempts.length;
          const left = result.issues.filter((i) => i.level === "error").length;
          const how = `${result.model}, ${rounds} ${rounds === 1 ? "round" : "rounds"}`;
          notify(
            left
              ? `Drafted (${how}) with ${left} problems left to fix by hand.`
              : result.tested
                ? `Drafted and test-ran on its sample input (${how}).`
                : `Drafted (${how}). Not test-run: it has steps with side effects, so try it yourself.`,
          );
          void loadAll();
          openWorkflow(id);
        }}
      />
      <div className="toast-region" aria-live="polite">
        {toast && <div className="toast">{toast}</div>}
      </div>
    </div>
  );
}
