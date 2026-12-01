/**
 * App shell: loads the catalogue, workflow list and AI health; routes between the board and the
 * approvals inbox via the URL hash so views survive a reload and the back button works.
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import { confirm, ConfirmHost } from "./components/Confirm.tsx";
import { useApprovalAlerts } from "./lib/alerts.ts";
import { pickFile } from "./lib/files.ts";
import { MotionConfig } from "motion/react";
import { Sidebar, SidebarToggle } from "./components/Sidebar.tsx";
import { useLive } from "./lib/live.ts";
import { useMediaQuery } from "./lib/media.ts";
import { ApprovalsView, Board, ComposerDialog, FilesView, Page, ReportView, SecretsView, SettingsView, SpendView } from "./pages.tsx";
import type { CatalogStep, Health, WorkflowSummary } from "./types.ts";

/** Parsed hash route. */
type Route = { view: "board"; id: string | null } | { view: "approvals" } | { view: "secrets" } | { view: "files" } | { view: "settings" } | { view: "spend" } | { view: "report"; runId: string };

/** Reads the current route from `#/w/<id>`, `#/approvals` or `#/secrets`. */
function readRoute(): Route {
  const h = window.location.hash;
  if (h.startsWith("#/approvals")) return { view: "approvals" };
  if (h.startsWith("#/secrets")) return { view: "secrets" };
  if (h.startsWith("#/settings")) return { view: "settings" };
  if (h.startsWith("#/files")) return { view: "files" };
  if (h.startsWith("#/spend")) return { view: "spend" };
  const report = /^#\/runs\/([\w-]+)\/report/.exec(h);
  if (report) return { view: "report", runId: report[1]! };
  const m = /^#\/w\/([\w-]+)/.exec(h);
  return { view: "board", id: m ? m[1]! : null };
}

/** Reads a saved preference; storage can be blocked (private modes), which must not break the board. */
function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Saves a preference when storage allows it. */
function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage blocked: the choice lasts for this page only */
  }
}

/** The application root. */
export function App() {
  const [catalog, setCatalog] = useState<Map<string, CatalogStep>>(new Map());
  const [workflows, setWorkflows] = useState<WorkflowSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [route, setRoute] = useState<Route>(readRoute);
  const [drawer, setDrawer] = useState(false);
  const [collapsed, setCollapsed] = useState(() => readPref("stepboard.sidebar") === "collapsed");
  const [peek, setPeek] = useState(false);
  const isDesktop = useMediaQuery("(min-width: 1100px)");
  const peekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const toggleButton = useRef<HTMLDivElement>(null);
  /** Collapses or pins the desktop sidebar and remembers the choice across reloads. */
  const toggleCollapsed = useCallback(() => {
    clearTimeout(peekTimer.current);
    setPeek(false);
    setCollapsed((c) => {
      writePref("stepboard.sidebar", c ? "expanded" : "collapsed");
      return !c;
    });
  }, []);
  /**
   * Hover on the toggle or the peeking sidebar. Entering opens after 150 ms (a pass-by doesn't);
   * leaving closes after 300 ms, so the pointer can cross from the toggle to the sidebar.
   */
  const peekHover = useCallback((inside: boolean) => {
    clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeek(inside), inside ? 150 : 300);
  }, []);
  /** Escape in a peek: close now and hand focus back to the toggle. */
  const closePeek = useCallback(() => {
    clearTimeout(peekTimer.current);
    setPeek(false);
    toggleButton.current?.querySelector("button")?.focus();
  }, []);
  const [composer, setComposer] = useState(false);
  // Fetched when first asked for, then kept so it can close with its animation.
  const [composerSeen, setComposerSeen] = useState(false);
  const [pendingKnown, setPending] = useState<number | null>(null);
  const pending = pendingKnown ?? 0;
  useApprovalAlerts(pendingKnown);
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

  /** Adds a workflow from a file. Its steps can run code, so the person is told before it lands. */
  const importFile = useCallback(async () => {
    try {
      const text = await pickFile(".json,application/json");
      if (text === null) return;
      const file = JSON.parse(text) as { graph?: { nodes?: { type?: string }[] } };
      const risky = file.graph?.nodes?.some((n) => n.type === "code" || n.type === "http");
      if (risky && !(await confirm("This workflow has Code or HTTP steps. They run on your computer with your secrets, so import only files you trust.", "Import"))) return;
      const { workflow, warnings } = await api.importWorkflow(file);
      await loadAll();
      openWorkflow(workflow.id);
      notify(warnings.length ? `Imported. ${warnings.map((w) => (/[.?!]$/.test(w) ? w : `${w}.`)).join(" ")}` : `Imported '${workflow.name}'.`);
    } catch (e) {
      notify(`Couldn't import: ${e instanceof SyntaxError ? "that file isn't JSON" : (e as Error).message}`);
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
    if (route.view === "secrets") return <SecretsView openMenu={() => setDrawer(true)} />;
    if (route.view === "settings")
      return <SettingsView health={health} openMenu={() => setDrawer(true)} onChanged={() => void api.health().then(setHealth).catch(() => undefined)} />;
    if (route.view === "spend") return <SpendView openMenu={() => setDrawer(true)} />;
    if (route.view === "files") return <FilesView openMenu={() => setDrawer(true)} />;
    if (route.view === "report") return <ReportView runId={route.runId} health={health} openMenu={() => setDrawer(true)} />;
    if (!ready || !currentId)
      return (
        <div className="workspace-message">
          {loadError ? (
            <>
              <h2 className="display-heading">The server isn't answering</h2>
              <p>Start it with npm run dev, then reload this page.</p>
            </>
          ) : workflows?.length === 0 ? (
            <>
              <h2 className="display-heading">An empty board</h2>
              <p>Describe a workflow or start a blank one from the left.</p>
            </>
          ) : (
            <p role="status">Loading…</p>
          )}
        </div>
      );
    return (
      <Board
        key={currentId}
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
    );
  }, [route, ready, currentId, catalog, workflows, loadError, refreshList, loadAll, openWorkflow, notify, setPendingStable, health]);

  return (
    <MotionConfig reducedMotion="user">
    <div className={`app ${collapsed ? "is-collapsed" : ""}`}>
      {collapsed && isDesktop && (
        <div ref={toggleButton} className="sidebar-toggle-slot">
          <SidebarToggle pending={pending} onPin={toggleCollapsed} onPeekHover={peekHover} />
        </div>
      )}
      <Sidebar
        collapsed={collapsed}
        peek={peek}
        onPeekHover={peekHover}
        onPeekClose={closePeek}
        onToggleCollapsed={toggleCollapsed}
        workflows={workflows}
        loadError={loadError}
        currentId={currentId}
        view={route.view === "report" ? "board" : route.view}
        pendingApprovals={pending}
        health={health}
        open={drawer}
        onClose={() => setDrawer(false)}
        onOpen={(id) => {
          setPeek(false);
          openWorkflow(id);
        }}
        onSecrets={() => {
          window.location.hash = "#/secrets";
          setDrawer(false);
          setPeek(false);
        }}
        onSettings={() => {
          window.location.hash = "#/settings";
          setDrawer(false);
          setPeek(false);
        }}
        onSpend={() => {
          window.location.hash = "#/spend";
          setDrawer(false);
          setPeek(false);
        }}
        onFiles={() => {
          window.location.hash = "#/files";
          setDrawer(false);
          setPeek(false);
        }}
        onApprovals={() => {
          window.location.hash = "#/approvals";
          setDrawer(false);
          setPeek(false);
        }}
        onNew={() => {
          setPeek(false);
          void createBlank();
        }}
        onImport={() => {
          setDrawer(false);
          setPeek(false);
          void importFile();
        }}
        onCompose={() => {
          setDrawer(false);
          setPeek(false);
          setComposerSeen(true);
          setComposer(true);
        }}
        onRetry={() => void loadAll()}
      />
      <main className="main"><Page at={`${route.view}:${route.view === "report" ? route.runId : (currentId ?? "")}`}>{main}</Page></main>
      {composerSeen && <Suspense fallback={null}><ComposerDialog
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
      /></Suspense>}
      <div className="toast-region" aria-live="polite">
        {toast && <div className="toast">{toast}</div>}
      </div>
      <ConfirmHost />
    </div>
    </MotionConfig>
  );
}
