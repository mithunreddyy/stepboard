/** Where time and AI tokens have gone: each workflow, then its steps, slowest first. */
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCallback, useEffect, useState } from "react";
import { formatCost, shortTokens, type Usage } from "../../../server/src/engine/usage.ts";
import type { WorkflowSpend } from "../../../server/src/db/spend.ts";
import { api } from "../api.ts";
import { formatMs } from "../lib/run-state.ts";

const tokens = (u: Usage | null) => (u ? shortTokens(u) : "none");

export function SpendView({ openMenu }: { openMenu: () => void }) {
  const [list, setList] = useState<WorkflowSpend[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState("");

  const load = useCallback(() => {
    setError(null);
    api.spend().then(setList, (e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const shown = list?.find((w) => w.id === chosen) ?? list?.[0];
  const anyCost = list?.some((w) => w.usage && formatCost(w.usage));

  return (
    <section className="approvals-page">
      <header className="topbar">
        <Button variant="ghost" className="btn btn-quiet menu-btn" onClick={openMenu} aria-label="Open workflow list">
          Workflows
        </Button>
        <h1 className="display-heading">Time and tokens</h1>
      </header>
      <div className="approvals-body">
        {error ? (
          <div className="grid justify-items-start gap-2">
            <p role="alert">The totals didn't load: {error}</p>
            <Button variant="outline" className="btn" onClick={load}>
              Try again
            </Button>
          </div>
        ) : list === null ? (
          <p className="muted" role="status">
            Adding it up…
          </p>
        ) : !shown ? (
          <p className="muted">Nothing has run yet.</p>
        ) : (
          <div className="grid w-full max-w-3xl content-start gap-6">
            <p className="muted">Counted from the runs StepBoard still keeps, so old runs drop out. Calls made by child runs are listed under the child workflow.</p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Workflow</TableHead>
                  <TableHead scope="col" className="text-right">
                    Runs
                  </TableHead>
                  <TableHead scope="col" className="text-right max-md:hidden">
                    Failed
                  </TableHead>
                  <TableHead scope="col" className="text-right">
                    AI used
                  </TableHead>
                  {anyCost && (
                    <TableHead scope="col" className="text-right max-md:hidden">
                      Service's cost
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((w) => (
                  <TableRow key={w.id}>
                    <TableCell className="whitespace-normal break-words">{w.name}</TableCell>
                    <TableCell className="text-right font-mono tabular-nums">{w.runs}</TableCell>
                    <TableCell className="text-right font-mono tabular-nums max-md:hidden">{w.failedRuns}</TableCell>
                    <TableCell className="text-right whitespace-normal">{tokens(w.usage)}</TableCell>
                    {anyCost && <TableCell className="text-right max-md:hidden">{(w.usage && formatCost(w.usage)) ?? ""}</TableCell>}
                  </TableRow>
                ))}
              </TableBody>
            </Table>

            <div className="grid gap-3">
              <Label htmlFor="spend-workflow">Steps of</Label>
              <div className="w-full max-w-sm">
              <NativeSelect id="spend-workflow" className="w-full" value={shown.id} onChange={(e) => setChosen(e.target.value)}>
                {list.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </NativeSelect>
              </div>
              {shown.steps.length === 0 ? (
                <p className="muted">No step has finished in the runs kept.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">Step</TableHead>
                      <TableHead scope="col" className="text-right max-md:hidden">
                        Times run
                      </TableHead>
                      <TableHead scope="col" className="text-right">
                        Average
                      </TableHead>
                      <TableHead scope="col" className="text-right max-md:hidden">
                        All together
                      </TableHead>
                      <TableHead scope="col" className="text-right">
                        AI used
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {shown.steps.map((s) => (
                      <TableRow key={s.id}>
                        <TableCell className="whitespace-normal break-words">
                          {s.name}
                          <span className="block text-xs text-muted-foreground">
                            {s.type}
                            {s.failures > 0 && `, failed ${s.failures} of ${s.runs}`}
                          </span>
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums max-md:hidden">{s.runs}</TableCell>
                        <TableCell className="text-right font-mono tabular-nums">{s.averageMs === null ? "" : formatMs(s.averageMs)}</TableCell>
                        <TableCell className="text-right font-mono tabular-nums max-md:hidden">{s.averageMs === null ? "" : formatMs(s.totalMs)}</TableCell>
                        <TableCell className="text-right whitespace-normal">{tokens(s.usage)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
