/**
 * The sidebar: new workflow, describe, approvals and secrets at the top, then a searchable list of
 * workflows grouped by when they were last edited, and the local model's status at the foot.
 *
 * On desktop it is pinned open or collapsed. Collapsed, it leaves the board the full width and
 * can be peeked at by hovering the toggle. Below 1100px it is a drawer.
 */
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NumberTicker } from "@/components/ui/number-ticker";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useMemo, useRef, useState } from "react";
import { useMediaQuery } from "../lib/media.ts";
import type { Health, WorkflowSummary } from "../types.ts";
import { BrandMark, ClockIcon, DescribeIcon, InboxIcon, FileIcon, KeyIcon, PlusIcon, SearchIcon, SettingsIcon, SidebarIcon } from "./Icons.tsx";

/** Props for the sidebar. */
interface Props {
  workflows: WorkflowSummary[] | null;
  loadError: string | null;
  currentId: string | null;
  view: "board" | "approvals" | "secrets" | "files" | "settings" | "spend";
  pendingApprovals: number;
  health: Health | null;
  /** Drawer open (narrow screens). */
  open: boolean;
  collapsed: boolean;
  peek: boolean;
  onToggleCollapsed: () => void;
  onPeekHover: (inside: boolean) => void;
  /** Closes a peek at once (Escape) and returns focus to the toggle. */
  onPeekClose: () => void;
  onClose: () => void;
  onOpen: (id: string) => void;
  onApprovals: () => void;
  onSecrets: () => void;
  onFiles: () => void;
  onSettings: () => void;
  onSpend: () => void;
  onNew: () => void;
  onCompose: () => void;
  onImport: () => void;
  onRetry: () => void;
}

/** Plain description of how a workflow starts, from its trigger config. */
function startsOn(w: WorkflowSummary): string {
  const kind = w.trigger?.kind;
  if (kind === "schedule") return w.trigger?.cron ? `Schedule ${String(w.trigger.cron)}` : "Schedule (not set)";
  if (kind === "webhook") return "Webhook";
  if (kind === "folder") return "New files in a folder";
  if (kind === "page") return "Page changes";
  return "Run by hand";
}

/** Today, the previous 7 days, and older, by local calendar day of the last edit. */
function groupByRecency(list: WorkflowSummary[]): { label: string; items: WorkflowSummary[] }[] {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const today = midnight.getTime();
  const weekAgo = today - 7 * 86_400_000;
  const groups = [
    { label: "Today", items: [] as WorkflowSummary[] },
    { label: "Previous 7 days", items: [] as WorkflowSummary[] },
    { label: "Older", items: [] as WorkflowSummary[] },
  ];
  for (const w of list) {
    const t = Date.parse(w.updatedAt);
    groups[t >= today ? 0 : t >= weekAgo ? 1 : 2]!.items.push(w);
  }
  return groups.filter((g) => g.items.length);
}

/** The sidebar. */
export function Sidebar(p: Props) {
  const { workflows, loadError, currentId, view, pendingApprovals, health, open, collapsed, peek } = p;
  const isDrawer = useMediaQuery("(max-width: 1099px)");
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  // Hidden: a closed drawer, or a collapsed desktop sidebar that isn't being peeked at.
  const hidden = isDrawer ? !open : collapsed && !peek;
  const shown = workflows?.filter((w) => w.name.toLowerCase().includes(query.trim().toLowerCase())) ?? null;
  const groups = useMemo(() => (shown ? groupByRecency(shown) : []), [shown]);

  /** Clears the search when collapsing, so a hidden filter never hides workflows. */
  const toggle = () => {
    setQuery("");
    p.onToggleCollapsed();
  };

  const navItem = (label: string, icon: React.ReactNode, current: boolean, onClick: () => void, extra?: React.ReactNode) => (
    <Button variant="plain" className={`side-item ${current ? "is-current" : ""}`} onClick={onClick} aria-current={current ? "page" : undefined}>
      <span className="side-icon">{icon}</span>
      <span className="side-label">{label}</span>
      {extra}
    </Button>
  );

  const content = (
    <>
      <div className="brand">
        <span className="brand-name">
          <BrandMark />
          StepBoard
        </span>
        {isDrawer ? (
          <Button variant="ghost" size="icon" className="icon-btn drawer-close" aria-label="Close workflow list" onClick={p.onClose}>
            ×
          </Button>
        ) : (
          <Button variant="ghost" size="icon" className="icon-btn" aria-label={collapsed ? "Keep the sidebar open" : "Collapse sidebar"} title={collapsed ? "Keep open" : "Collapse sidebar"} onClick={toggle}>
            <SidebarIcon />
          </Button>
        )}
      </div>

      <div className="side-group">
        <Button variant="plain" className="side-item side-new" onClick={p.onNew}>
          <span className="side-icon">
            <PlusIcon />
          </span>
          <span className="side-label">New workflow</span>
        </Button>
        {navItem("Describe a workflow", <DescribeIcon />, false, p.onCompose)}
        {navItem("Import a workflow", <FileIcon />, false, p.onImport)}
        {navItem("Approvals", <InboxIcon />, view === "approvals", p.onApprovals, pendingApprovals > 0 ? <span className="count" aria-label={`${pendingApprovals} waiting`}><NumberTicker value={pendingApprovals} className="tracking-normal text-inherit dark:text-inherit" /></span> : null)}
        {navItem("Secrets", <KeyIcon />, view === "secrets", p.onSecrets)}
        {navItem("Files", <FileIcon />, view === "files", p.onFiles)}
        {navItem("Time and tokens", <ClockIcon />, view === "spend", p.onSpend)}
        {navItem("Settings", <SettingsIcon />, view === "settings", p.onSettings)}
      </div>

      <label className="side-search">
        <span className="side-icon">
          <SearchIcon />
        </span>
        <Input
          ref={search}
          type="search"
          className="h-auto min-h-0 rounded-none border-0 bg-transparent p-0 shadow-none focus-visible:ring-0 max-md:h-full dark:bg-transparent"
          placeholder="Search workflows"
          aria-label="Search workflows"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && query) {
              e.stopPropagation();
              setQuery("");
            }
          }}
        />
      </label>

      <div className="side-list">
        {loadError ? (
          <div className="sidebar-note">
            <p>Couldn't reach the StepBoard server: {loadError}</p>
            <Button variant="outline" className="btn" onClick={p.onRetry}>
              Try again
            </Button>
          </div>
        ) : shown === null ? (
          <p className="sidebar-note" role="status">
            Loading workflows…
          </p>
        ) : workflows!.length === 0 ? (
          <p className="sidebar-note">No workflows yet. Start one above, in plain words or on a blank board.</p>
        ) : shown.length === 0 ? (
          <p className="sidebar-note">Nothing matches "{query.trim()}".</p>
        ) : (
          groups.map((g) => (
            <section key={g.label} className="side-section" aria-label={g.label}>
              <h2 className="sidebar-heading">{g.label}</h2>
              <ul className="wf-list">
                {g.items.map((w) => {
                  const current = view === "board" && currentId === w.id;
                  return (
                    <li key={w.id}>
                      <Button variant="plain" className={`wf-item ${current ? "is-current" : ""}`} aria-current={current ? "page" : undefined} title={`${w.name}\n${startsOn(w)}, ${w.steps} steps`} onClick={() => p.onOpen(w.id)}>
                        <span className="wf-name">{w.name}</span>
                        {current && (
                          <span className="wf-meta">
                            {startsOn(w)}, {w.steps} steps
                          </span>
                        )}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </div>

      <footer className="sidebar-foot" role="status">
        {health === null ? (
          <span className="ai-status">Checking the model…</span>
        ) : (
          <span className="ai-status">
            <span className={`model-dot ${health.ai.reachable ? "is-up" : "is-down"}`} aria-hidden />
            {health.ai.reachable ? `${health.ai.defaultModel} on ${health.ai.provider}` : <a href="#/settings" onClick={p.onClose}>No model for AI steps. Set one up</a>}
          </span>
        )}
      </footer>
    </>
  );

  if (isDrawer)
    return (
      <Sheet open={open} onOpenChange={(next) => !next && p.onClose()}>
        <SheetContent side="left" showCloseButton={false} className="w-[min(300px,86vw)] gap-0 p-0">
          <SheetTitle className="sr-only">Workflows</SheetTitle>
          <SheetDescription className="sr-only">Your workflows and pages</SheetDescription>
          <nav className="sidebar is-open" aria-label="Workflows">
            {content}
          </nav>
        </SheetContent>
      </Sheet>
    );

  return (
    <nav
      className={`sidebar ${collapsed ? "is-collapsed" : ""} ${collapsed && peek ? "is-peek" : ""}`}
      aria-label="Workflows"
      inert={hidden}
      onMouseEnter={() => collapsed && p.onPeekHover(true)}
      onMouseLeave={() => collapsed && p.onPeekHover(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && collapsed && peek) p.onPeekClose();
      }}
    >
      {content}
    </nav>
  );
}

/**
 * The toggle shown at the top-left while the sidebar is collapsed. Hovering peeks; clicking (or
 * Enter) keeps the sidebar open. It carries the approvals count so a waiting run stays visible.
 */
export function SidebarToggle({ pending, onPin, onPeekHover }: { pending: number; onPin: () => void; onPeekHover: (inside: boolean) => void }) {
  return (
    <Button variant="ghost" size="icon" className="sidebar-toggle icon-btn" aria-label={pending ? `Open sidebar, ${pending} approvals waiting` : "Open sidebar"} title="Open sidebar" onClick={onPin} onMouseEnter={() => onPeekHover(true)} onMouseLeave={() => onPeekHover(false)}>
      <SidebarIcon />
      {pending > 0 && <span className="toggle-count">{pending}</span>}
    </Button>
  );
}
