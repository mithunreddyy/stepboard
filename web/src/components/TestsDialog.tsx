/** Saved inputs and outputs of a workflow, run again to see what a change did. */
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCallback, useEffect, useState } from "react";
import type { Check } from "../../../server/src/runs/checks.ts";
import { api, type CheckResult } from "../api.ts";
import { Dialog } from "./Dialog.tsx";

interface Props {
  open: boolean;
  workflowId: string;
  /** A successful run on screen, which can be saved as a test. */
  runId: string | null;
  onClose: () => void;
  /** Saves the board first, so what is tested is what is shown. */
  beforeRun: () => Promise<void>;
}

const short = (v: unknown) => {
  const text = typeof v === "string" ? v : JSON.stringify(v);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
};

export function TestsDialog({ open, workflowId, runId, onClose, beforeRun }: Props) {
  const [data, setData] = useState<{ allowed: boolean; checks: Check[] } | null>(null);
  const [results, setResults] = useState<Record<string, CheckResult | "running">>({});
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const running = Object.values(results).includes("running");

  const load = useCallback(() => api.checks(workflowId).then(setData, (e: Error) => setError(e.message)), [workflowId]);
  useEffect(() => {
    if (!open) return;
    setError(null);
    setResults({});
    void load();
  }, [open, load]);

  const act = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
      setResults((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== "running")));
    }
  };

  /** One after another, so a model on this machine isn't asked everything at once. */
  const runAll = () =>
    act(async () => {
      await beforeRun();
      setResults({});
      for (const c of data!.checks) {
        setResults((r) => ({ ...r, [c.id]: "running" }));
        const result = await api.runCheck(workflowId, c.id);
        setResults((r) => ({ ...r, [c.id]: result }));
      }
    });

  return (
    <Dialog
      open={open}
      title="Tests"
      onClose={onClose}
      wide
      footer={
        data?.allowed && data.checks.length ? (
          <Button disabled={running} onClick={() => void runAll()}>
            {running ? "Running…" : "Run all"}
          </Button>
        ) : undefined
      }
    >
      {error && (
        <p className="issue issue-error" role="alert">
          {error}
        </p>
      )}
      {!data ? (
        <p className="muted" role="status">
          Loading…
        </p>
      ) : !data.allowed ? (
        <p className="muted">Tests run the workflow for real, so they are offered only when no step changes anything outside it. This one has steps that can (sending, approvals, memory, files or other workflows).</p>
      ) : (
        <>
          <p className="muted">Each test gives the workflow the same input again, without cached results, and shows where the output differs. AI answers can differ even when nothing is wrong, and each run uses tokens.</p>
          {runId ? (
            <form
              className="grid gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await api.addCheck(workflowId, runId, name.trim());
                  setName("");
                  await load();
                });
              }}
            >
              <Label htmlFor="test-name">Save the run on screen as a test</Label>
              <div className="flex gap-2">
                <Input id="test-name" className="max-md:h-11" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, such as Empty list" />
                <Button type="submit" variant="outline" className="max-md:h-11">
                  Save
                </Button>
              </div>
            </form>
          ) : (
            <p className="text-sm text-muted-foreground">To add a test, run the workflow, open a run that succeeded and come back.</p>
          )}
          <ul className="grid divide-y">
            {data.checks.map((c) => {
              const r = results[c.id];
              return (
                <li key={c.id} className="grid min-w-0 gap-1 py-2.5">
                  <div className="flex items-center gap-3">
                    <p className="min-w-0 flex-1 break-words text-sm font-medium">{c.name}</p>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11 pointer-coarse:min-h-11"
                      disabled={running}
                      aria-label={`Delete test ${c.name}`}
                      onClick={() => void act(() => api.deleteCheck(workflowId, c.id).then(load))}
                    >
                      Delete
                    </Button>
                  </div>
                  {r === "running" && <p className="muted">Running…</p>}
                  {r && r !== "running" && (
                    <div className="grid min-w-0 gap-1 text-sm" role="status">
                      <p className={r.status === "succeeded" && !r.differences.length ? "" : "font-medium"}>
                        {r.status !== "succeeded" ? `Run ${r.status}: ${r.error ?? ""}` : r.differences.length ? `Output differs in ${r.differences.length} ${r.differences.length === 1 ? "place" : "places"}` : "Same output"}
                      </p>
                      {r.differences.map((d) => (
                        <p key={d.path} className="break-words text-muted-foreground">
                          <span className="font-mono">{d.path}</span>: was {short(d.expected)}, now {short(d.actual)}
                        </p>
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {data.checks.length === 0 && <p className="muted">No tests yet.</p>}
        </>
      )}
    </Dialog>
  );
}
