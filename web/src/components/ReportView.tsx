/**
 * A run's report as a page to read, print or download. Renders the server's report model, so the
 * page and every file say the same thing.
 */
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
          <table className="report-table">
            <thead>
              <tr>
                {b.columns.map((c) => (
                  <th key={c} scope="col">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((v, j) => (
                    <td key={j}>{v}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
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
        <button className="btn btn-quiet menu-btn" onClick={openMenu} aria-label="Open workflow list">
          Workflows
        </button>
        {report && (
          <a className="btn btn-quiet" href={`#/w/${encodeURIComponent(report.workflowId)}`}>
            Back to the workflow
          </a>
        )}
        {report?.finished && (
          <nav className="report-downloads" aria-label="Download this report">
            {health?.pdf && (
              <a className="btn" href={file("pdf")} download>
                PDF
              </a>
            )}
            <a className="btn" href={file("tex")} download>
              LaTeX
            </a>
            <a className="btn" href={file("md")} download>
              Markdown
            </a>
            {hasTable && (
              <a className="btn" href={file("csv")} download>
                CSV
              </a>
            )}
            <a className="btn" href={file("json")} download>
              JSON
            </a>
            <button className="btn btn-primary" onClick={() => window.print()}>
              Print
            </button>
          </nav>
        )}
      </header>

      <div className="report-scroll">
        {error ? (
          <div className="report-doc">
            <h1 className="serif-heading">{error.status === 404 ? "No such run" : "The report didn't load"}</h1>
            <p className="muted">{error.status === 404 ? "This run may have been deleted with its workflow." : error.message}</p>
            {error.status !== 404 && (
              <button className="btn" onClick={() => void load()}>
                Try again
              </button>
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
                <table className="report-table">
                  <thead>
                    <tr>
                      <th scope="col">Step</th>
                      <th scope="col">Type</th>
                      <th scope="col">Status</th>
                      <th scope="col" className="num">
                        Time
                      </th>
                      <th scope="col">Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.steps.map((s) => (
                      <tr key={s.id}>
                        <td>{s.name}</td>
                        <td className="mono">{s.type}</td>
                        <td>
                          <span className={`step-status-inline status-${s.status === "running" ? "running" : s.status}`}>
                            <span className="status-dot" aria-hidden />
                            {STEP_STATUS[s.status]}
                          </span>
                        </td>
                        <td className="num mono">{s.durationMs === null ? "" : formatMs(s.durationMs)}</td>
                        <td>{s.error ?? (s.reused ? `Reused from ${s.reused}` : "")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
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

