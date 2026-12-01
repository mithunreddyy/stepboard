/**
 * A run's report as a page to read, print or download. Renders the server's report model, so the
 * page and every file say the same thing.
 */
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api.ts";
import { useLive } from "../lib/live.ts";
import { formatMs } from "../lib/run-state.ts";
import type { Block, Health, Report, Section } from "../types.ts";

/** Props for the page. */
interface Props {
  runId: string;
  health: Health | null;
  openMenu: () => void;
  toggle?: React.ReactNode;
}

const STEP_STATUS: Record<string, string> = { done: "Done", failed: "Failed", skipped: "Skipped", waiting: "Waiting", running: "Running", pending: "Not reached" };

function BlockView({ b }: { b: Block }) {
  switch (b.kind) {
    case "text":
      return (
        <>
          {b.paragraphs.map((p, i) => (
            <p key={i} className="report-text">
              {p}
            </p>
          ))}
        </>
      );
    case "empty":
      return <p className="report-empty">{b.text}</p>;
    case "list":
      return (
        <ul className="report-list">
          {b.items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      );
    case "fields":
      return (
        <dl className="report-fields">
          {b.rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      );
    case "table":
      return (
        <div className="report-table-wrap">
          <Table className="report-table">
            <TableHeader>
              <TableRow>
                {b.columns.map((c) => (
                  <TableHead key={c} scope="col">
                    {c}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {b.rows.map((row, i) => (
                <TableRow key={i}>
                  {row.map((v, j) => (
                    <TableCell key={j}>{v}</TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {b.total > b.rows.length && (
            <p className="report-empty">
              Showing the first {b.rows.length} of {b.total} rows. The CSV and JSON downloads have every row.
            </p>
          )}
        </div>
      );
    case "code":
      return <pre className="json report-code">{b.text}</pre>;
  }
}

function Sections({ list }: { list: Section[] }) {
  return (
    <>
      {list.map((s, i) => (
        <section key={`${s.heading}-${i}`} className="report-section">
          {i === 0 ? <h2>{s.heading}</h2> : <h3>{s.heading}</h3>}
          {s.blocks.map((b, j) => (
            <BlockView key={j} b={b} />
          ))}
        </section>
      ))}
    </>
  );
}

/** What a step's row says beyond its status. */
const noteOf = (s: { error: string | null; reused: string | null; ai?: string | null }) => s.error ?? [s.reused && `Reused from ${s.reused}`, s.ai].filter(Boolean).join(", ");

/** The page. */
export function ReportView({ runId, health, openMenu, toggle }: Props) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setReport(await api.report(runId));
      setError(null);
    } catch (e) {
      setError({ status: e instanceof ApiError ? e.status : 0, message: (e as Error).message });
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load]);

  // A report opened while its run is going refreshes when the run ends.
  useLive((m) => {
    if (m.kind === "run" && m.run.id === runId && report && !report.finished && !["queued", "running", "waiting"].includes(m.run.status)) void load();
  });

  const file = (ext: string) => `/api/runs/${runId}/report.${ext}`;
  const hasTable = !!report?.result.some((s) => s.blocks.some((b) => b.kind === "table"));

  return (
    <section className="approvals-page report-page">
      <header className="topbar report-bar">
        {toggle}
        <Button variant="ghost" className="btn btn-quiet menu-btn" onClick={openMenu} aria-label="Open workflow list">
          Workflows
        </Button>
        {report && (
          <Button asChild variant="ghost"><a href={`#/w/${encodeURIComponent(report.workflowId)}`}>
            Back to the workflow
          </a></Button>
        )}
        {report?.finished && (
          <nav className="report-downloads" aria-label="Download this report">
            {health?.pdf && (
              <Button asChild variant="outline"><a href={file("pdf")} download>
                PDF
              </a></Button>
            )}
            <Button asChild variant="outline"><a href={file("tex")} download>
              LaTeX
            </a></Button>
            <Button asChild variant="outline"><a href={file("md")} download>
              Markdown
            </a></Button>
            {hasTable && (
              <Button asChild variant="outline"><a href={file("csv")} download>
                CSV
              </a></Button>
            )}
            <Button asChild variant="outline"><a href={file("json")} download>
              JSON
            </a></Button>
            <Button variant="default" className="btn btn-primary" onClick={() => window.print()}>
              Print
            </Button>
          </nav>
        )}
      </header>

      <div className="report-scroll">
        {error ? (
          <div className="report-doc">
            <h1 className="display-heading">{error.status === 404 ? "No such run" : "The report didn't load"}</h1>
            <p className="muted">{error.status === 404 ? "This run may have been deleted with its workflow." : error.message}</p>
            {error.status !== 404 && (
              <Button variant="outline" className="btn" onClick={() => void load()}>
                Try again
              </Button>
            )}
          </div>
        ) : !report ? (
          <p className="report-doc muted" role="status">
            Loading the report…
          </p>
        ) : (
          <article className="report-doc">
            <header className="report-title">
              <h1>{report.title}</h1>
              <p className="muted">Run report, {report.runId}</p>
            </header>
            {!report.finished && <p className="note">This run is still going; the report fills in when it ends.</p>}
            {!health?.pdf && report.finished && <p className="report-hint muted">For a PDF, use Print and choose Save as PDF, or compile the LaTeX file (it builds in Overleaf or any TeX install).</p>}

            <section className="report-section">
              <h2>Summary</h2>
              <dl className="report-fields">
                {report.meta.map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </section>

            <Sections list={report.result} />

            <section className="report-section">
              <h2>Steps</h2>
              <div className="report-table-wrap">
                <Table className="report-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">Step</TableHead>
                      <TableHead scope="col" className="max-md:hidden">Type</TableHead>
                      <TableHead scope="col">Status</TableHead>
                      <TableHead scope="col" className="num">
                        Time
                      </TableHead>
                      <TableHead scope="col" className="max-md:hidden">Note</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {report.steps.map((s) => (
                      <TableRow key={s.id}>
                        <TableCell className="whitespace-normal">
                          {s.name}
                          {/* On a phone the note sits under the name instead of off the side. */}
                          <span className="block break-words text-xs text-muted-foreground md:hidden print:hidden">{noteOf(s)}</span>
                        </TableCell>
                        <TableCell className="mono max-md:hidden">{s.type}</TableCell>
                        <TableCell>
                          <span className={`step-status-inline status-${s.status === "running" ? "running" : s.status}`}>
                            <span className="status-dot" aria-hidden />
                            {STEP_STATUS[s.status]}
                          </span>
                        </TableCell>
                        <TableCell className="num mono">{s.durationMs === null ? "" : formatMs(s.durationMs)}</TableCell>
                        <TableCell className="whitespace-normal max-md:hidden">{noteOf(s)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </section>

            <Sections list={report.input} />

            {report.errors.length > 0 && (
              <section className="report-section">
                <h2>Errors</h2>
                <ul className="report-list report-errors">
                  {report.errors.map((e, i) => (
                    <li key={i}>{e}</li>
                  ))}
                </ul>
              </section>
            )}
          </article>
        )}
      </div>
    </section>
  );
}

