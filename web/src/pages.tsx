/**
 * The routed pages and the Composer, each loaded the first time it is opened, so the first screen
 * doesn't wait for the board library or pages nobody has visited.
 */
import { Component, lazy, Suspense, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

export const ApprovalsView = lazy(() => import("./components/ApprovalsView.tsx").then((m) => ({ default: m.ApprovalsView })));
export const ComposerDialog = lazy(() => import("./components/ComposerDialog.tsx").then((m) => ({ default: m.ComposerDialog })));
export const FilesView = lazy(() => import("./components/FilesView.tsx").then((m) => ({ default: m.FilesView })));
export const ReportView = lazy(() => import("./components/ReportView.tsx").then((m) => ({ default: m.ReportView })));
export const SecretsView = lazy(() => import("./components/SecretsView.tsx").then((m) => ({ default: m.SecretsView })));
export const SpendView = lazy(() => import("./components/SpendView.tsx").then((m) => ({ default: m.SpendView })));
export const SettingsView = lazy(() => import("./components/SettingsView.tsx").then((m) => ({ default: m.SettingsView })));

/** The board. Give it a `key` per workflow so each starts fresh. */
export const Board = lazy(() => import("./components/Board.tsx").then((m) => ({ default: m.Board })));

/** A page that failed to load (the server restarted with a new build, or is gone) offers a reload. */
class LoadError extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="workspace-message" role="alert">
        <h2 className="display-heading">This page didn't load</h2>
        <p>Check that StepBoard is running, then reload.</p>
        <Button variant="outline" className="btn" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
    );
  }
}

/** Shows a loading line while a page arrives. `at` changes with the route and clears an old error. */
export function Page({ at, children }: { at: string; children: ReactNode }) {
  return (
    <LoadError key={at}>
      <Suspense
        fallback={
          <div className="workspace-message">
            <p role="status">Loading…</p>
          </div>
        }
      >
        {children}
      </Suspense>
    </LoadError>
  );
}
