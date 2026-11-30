/**
 * REST + SSE API. Every route is listed here so the whole surface is readable in one place.
 *
 *   GET    /api/health                         server + AI status
 *   GET    /api/steps                          step catalogue (palette + inspector forms)
 *   GET    /api/workflows                      list
 *   POST   /api/workflows                      create {name, description?, graph?}
 *   GET    /api/workflows/:id                  read
 *   PUT    /api/workflows/:id                  update {name?, description?, graph?, enabled?, expectedVersion?}
 *   DELETE /api/workflows/:id                  delete
 *   POST   /api/workflows/:id/duplicate        copy
 *   POST   /api/workflows/:id/validate         validate {graph?} (defaults to the saved graph)
 *   GET    /api/workflows/:id/insights         learned weights, ranks, critical path
 *   GET    /api/workflows/:id/runs             run history
 *   POST   /api/workflows/:id/runs             start {input?, useCache?, model?, wait?}
 *   GET    /api/runs/:id                       run + journal
 *   POST   /api/runs/:id/cancel                cancel
 *   POST   /api/runs/:id/fork                  smart fork {nodeId, input?, useCache?, model?} (model defaults to the source run's)
 *   POST   /api/runs/:id/approvals/:nodeId     decide {decision, comment?}
 *   GET    /api/approvals?status=pending       inbox
 *   POST   /api/compose                        AI Composer {description, model?, save?}
 *   POST   /api/layout                         auto-layout {graph}
 *   DELETE /api/cache                          clear memo cache
 *   GET    /api/events?runId=&after=           server-sent events (journal replay + live)
 *   POST   /hooks/:workflowId[?wait=1]         webhook trigger
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import { composeWorkflow } from "../ai/composer.ts";
import type { AiProvider } from "../ai/provider.ts";
import { validateGraph } from "../engine/graph.ts";
import { autoLayout } from "../engine/layout.ts";
import type { StepRegistry } from "../engine/step-definition.ts";
import type { Json, WorkflowGraph } from "../engine/types.ts";
import type { ApprovalRepo, MemoryRepo, RunRepo, SecretRepo, SeenRepo, SqliteStepCache, TriggerStateRepo, WorkflowRepo } from "../db/repositories.ts";
import type { TriggerHub } from "../triggers/hub.ts";
import { toCsv } from "../report/csv.ts";
import { toLatex } from "../report/latex.ts";
import { toMarkdown } from "../report/markdown.ts";
import { buildReport, firstTable } from "../report/model.ts";
import { compilePdf } from "../report/pdf.ts";
import type { RunManager } from "../runs/run-manager.ts";
import { describeCatalog } from "../steps/registry.ts";
import { HttpError, Router, type Request } from "./router.ts";

/** Dependencies of the API layer. */
export interface ApiDeps {
  workflows: WorkflowRepo;
  runs: RunRepo;
  approvals: ApprovalRepo;
  cache: SqliteStepCache;
  manager: RunManager;
  registry: StepRegistry;
  ai: AiProvider;
  /** Preferred model for the Composer, used only when the provider has it installed. */
  composerModel?: string;
  secrets?: SecretRepo;
  memory?: MemoryRepo;
  seen?: SeenRepo;
  triggers?: TriggerHub;
  triggerState?: TriggerStateRepo;
  /** Path of a TeX engine for report PDFs, or null when none is installed. */
  pdfEngine?: string | null;
}

/** Narrows an unknown body to an object (or throws 400). */
function obj(body: unknown): Record<string, unknown> {
  if (body === undefined) return {};
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object body");
  return body as Record<string, unknown>;
}

/** Light structural check of a graph from the client; the validator does the real work. */
function asGraph(v: unknown): WorkflowGraph {
  const g = v as WorkflowGraph;
  if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.edges)) throw new HttpError(400, "graph must have nodes[] and edges[]");
  return g;
}

/** A starter graph for new workflows: trigger → output. */
function starterGraph(registry: StepRegistry): WorkflowGraph {
  return {
    nodes: [
      { id: "start", type: "trigger", name: "Start", config: registry.get("trigger")!.defaults(), position: { x: 80, y: 200 } },
      { id: "result", type: "output", name: "Result", config: registry.get("output")!.defaults(), position: { x: 400, y: 200 } },
    ],
    edges: [{ id: "e_start_result", source: "start", target: "result", sourceHandle: null }],
  };
}

/** Writes one SSE frame. */
function sse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Builds the router with every API route. */
export function createApi(d: ApiDeps): Router {
  const r = new Router();
  /** Validates a graph, including that every `secrets.x` it reads exists. */
  const check = (graph: WorkflowGraph) => validateGraph(graph, d.registry, d.secrets ? new Set(d.secrets.list().map((s) => s.name)) : undefined);
  /** Re-syncs trigger sources after a workflow is created, edited or deleted; passes the value through. */
  const changed = <T,>(value: T): T => {
    d.triggers?.sync();
    return value;
  };

  r.on("GET", "/api/health", async () => {
    const models = await d.ai.listModels();
    const composerModel = d.composerModel && models.includes(d.composerModel) ? d.composerModel : d.ai.defaultModel;
    return { ok: true, ai: { provider: d.ai.name, defaultModel: d.ai.defaultModel, composerModel, reachable: models.length > 0, models }, activeRuns: d.manager.activeCount, pdf: !!d.pdfEngine };
  });

  /** The report model for a run, from its record and journal. */
  const runOf = (runId: string) => {
    const run = d.runs.get(runId);
    if (!run) throw new HttpError(404, "Run not found");
    return run;
  };
  /** The report model; `allRows` lifts the page's 500-row cap for data downloads. */
  const reportOf = (runId: string, allRows = false) => {
    const run = runOf(runId);
    return buildReport(run, d.runs.events(run.id), d.workflows.get(run.workflowId)?.name ?? run.workflowId, allRows ? { maxRows: Number.POSITIVE_INFINITY } : {});
  };

  r.on("GET", "/api/runs/:id/report", (req) => reportOf(req.params.id!));

  // Downloads: /api/runs/<id>/report.<tex|md|csv|json|pdf>. Matched as one segment because the
  // router only captures parameters that follow a slash.
  r.on("GET", "/api/runs/:id/:file", async (req) => {
    const ext = /^report\.(tex|md|csv|json|pdf)$/.exec(req.params.file!)?.[1];
    if (!ext) throw new HttpError(404, "Not found");
    // CSV and JSON are data: every row. LaTeX and Markdown are for reading: the capped report.
    const report = reportOf(req.params.id!, ext === "csv" || ext === "json");
    const slug = report.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "report";
    let body: string | Buffer;
    let type: string;
    if (ext === "tex") [body, type] = [toLatex(report), "application/x-tex; charset=utf-8"];
    else if (ext === "md") [body, type] = [toMarkdown(report), "text/markdown; charset=utf-8"];
    else if (ext === "json") [body, type] = [JSON.stringify({ ...report, output: runOf(req.params.id!).output }, null, 2), "application/json; charset=utf-8"];
    else if (ext === "csv") {
      const table = firstTable(report);
      if (!table) throw new HttpError(404, "This result has no table");
      [body, type] = [toCsv(table), "text/csv; charset=utf-8"];
    } else {
      if (!d.pdfEngine) throw new HttpError(501, "No TeX engine found. Install tectonic or a TeX distribution, or use Print > Save as PDF.");
      [body, type] = [await compilePdf(toLatex(report), d.pdfEngine), "application/pdf"];
    }
    req.res.writeHead(200, { "content-type": type, "content-length": Buffer.byteLength(body), "content-disposition": `attachment; filename="${slug}-${report.runId}.${ext}"`, "cache-control": "no-store" });
    req.res.end(body);
    return undefined;
  });

  r.on("GET", "/api/steps", () => describeCatalog(d.registry));

  r.on("GET", "/api/workflows", () => d.workflows.list().map(({ graph, ...w }) => ({ ...w, steps: graph.nodes.length, trigger: graph.nodes.find((n) => n.type === "trigger")?.config ?? null })));

  r.on("POST", "/api/workflows", (req) => {
    const b = obj(req.body);
    const graph = b.graph ? asGraph(b.graph) : starterGraph(d.registry);
    return changed(d.workflows.create({ name: String(b.name || "Untitled workflow"), description: String(b.description ?? ""), graph }));
  });

  r.on("GET", "/api/workflows/:id", (req) => {
    const wf = d.workflows.get(req.params.id!);
    if (!wf) throw new HttpError(404, "Workflow not found");
    return { ...wf, issues: check(wf.graph) };
  });

  r.on("PUT", "/api/workflows/:id", (req) => {
    const b = obj(req.body);
    const wf = d.workflows.update(
      req.params.id!,
      {
        ...(b.name !== undefined ? { name: String(b.name) } : {}),
        ...(b.description !== undefined ? { description: String(b.description) } : {}),
        ...(b.graph !== undefined ? { graph: asGraph(b.graph) } : {}),
        ...(b.enabled !== undefined ? { enabled: !!b.enabled } : {}),
      },
      typeof b.expectedVersion === "number" ? b.expectedVersion : undefined,
    );
    changed(wf);
    return { ...wf, issues: check(wf.graph) };
  });

  r.on("DELETE", "/api/workflows/:id", (req) => {
    d.workflows.delete(req.params.id!);
    d.triggerState?.delete(req.params.id!);
    d.memory?.delete(req.params.id!);
    d.seen?.clear(req.params.id!);
    changed(null);
    return { ok: true };
  });

  r.on("POST", "/api/workflows/:id/duplicate", (req) => {
    const wf = d.workflows.get(req.params.id!);
    if (!wf) throw new HttpError(404, "Workflow not found");
    return changed(d.workflows.create({ name: `${wf.name} (copy)`, description: wf.description, graph: wf.graph }));
  });

  r.on("POST", "/api/workflows/:id/validate", (req) => {
    const b = obj(req.body);
    const graph = b.graph ? asGraph(b.graph) : d.workflows.get(req.params.id!)?.graph;
    if (!graph) throw new HttpError(404, "Workflow not found");
    return { issues: check(graph) };
  });

  r.on("GET", "/api/workflows/:id/insights", (req) => d.manager.insights(req.params.id!));

  r.on("GET", "/api/workflows/:id/runs", (req) => d.runs.listForWorkflow(req.params.id!, Number(req.query.get("limit")) || 50));

  r.on("POST", "/api/workflows/:id/runs", async (req) => {
    const b = obj(req.body);
    const model = typeof b.model === "string" && b.model.trim() ? b.model.trim() : null;
    const run = d.manager.start({ workflowId: req.params.id!, input: (b.input ?? {}) as Json, trigger: "manual", useCache: b.useCache !== false, model });
    if (b.wait) return { run: d.runs.get(run.id), outcome: await d.manager.waitFor(run.id) };
    return run;
  });

  r.on("GET", "/api/runs/:id", (req) => {
    const run = d.runs.get(req.params.id!);
    if (!run) throw new HttpError(404, "Run not found");
    return { ...run, events: d.runs.events(run.id) };
  });

  r.on("POST", "/api/runs/:id/cancel", (req) => {
    d.manager.cancel(req.params.id!);
    return { ok: true };
  });

  r.on("POST", "/api/runs/:id/fork", (req) => {
    const b = obj(req.body);
    if (typeof b.nodeId !== "string") throw new HttpError(400, "nodeId is required");
    return d.manager.fork(req.params.id!, b.nodeId, {
      ...(b.input !== undefined ? { input: b.input as Json } : {}),
      ...(typeof b.model === "string" ? { model: b.model.trim() || null } : {}),
      useCache: b.useCache !== false,
    });
  });

  r.on("POST", "/api/runs/:id/approvals/:nodeId", (req) => {
    const b = obj(req.body);
    if (b.decision !== "approve" && b.decision !== "reject") throw new HttpError(400, "decision must be approve or reject");
    d.manager.decide(req.params.id!, req.params.nodeId!, b.decision, String(b.comment ?? ""));
    return { ok: true };
  });

  r.on("GET", "/api/approvals", (req) => {
    const status = req.query.get("status");
    const list = d.approvals.list(status === "pending" || status === "decided" || status === "cancelled" ? status : undefined);
    const names = new Map(d.workflows.list().map((w) => [w.id, w.name]));
    return list.map((a) => ({ ...a, workflowName: names.get(a.workflowId) ?? a.workflowId }));
  });

  r.on("POST", "/api/compose", async (req) => {
    const b = obj(req.body);
    const description = String(b.description ?? "").trim();
    if (description.length < 8) throw new HttpError(400, "Describe the workflow in a sentence or two");
    // Designing a graph needs more reasoning than running a step: prefer the larger composer
    // model when it is installed (one-prompt test, n=4 each: 9B 4 of 4 correct, 4B 2 of 4).
    let model = typeof b.model === "string" && b.model ? b.model : undefined;
    if (!model && d.composerModel && (await d.ai.listModels()).includes(d.composerModel)) model = d.composerModel;
    const result = await composeWorkflow(description, d.ai, d.registry, { model, signal: AbortSignal.timeout(300_000) });
    if (b.save) {
      const wf = changed(d.workflows.create({ name: result.name, description: result.description, graph: result.graph }));
      return { ...result, workflow: wf };
    }
    return result;
  });

  r.on("POST", "/api/layout", (req) => autoLayout(asGraph(obj(req.body).graph)));

  // Secret values go in and never come back out; responses carry names and times only.
  r.on("GET", "/api/secrets", () => d.secrets?.list() ?? []);
  r.on("PUT", "/api/secrets/:name", (req) => {
    if (!d.secrets) throw new HttpError(404, "Secrets are not available");
    const value = obj(req.body).value;
    if (typeof value !== "string") throw new HttpError(400, "A secret needs a value");
    return d.secrets.set(req.params.name!, value);
  });
  r.on("DELETE", "/api/secrets/:name", (req) => {
    if (!d.secrets?.delete(req.params.name!)) throw new HttpError(404, "No secret with that name");
    return { deleted: true };
  });

  // What a workflow remembers between runs; values are shown read-only and can be forgotten.
  r.on("GET", "/api/workflows/:id/memory", (req) => ({ memory: d.memory?.list(req.params.id!) ?? [], seen: d.seen?.counts(req.params.id!) ?? [] }));
  r.on("DELETE", "/api/workflows/:id/memory/:key", (req) => {
    if (!d.memory?.delete(req.params.id!, req.params.key!)) throw new HttpError(404, "Nothing is remembered under that key");
    return { ok: true };
  });
  r.on("DELETE", "/api/workflows/:id/seen/:stepId", (req) => {
    d.seen?.clear(req.params.id!, req.params.stepId!);
    return { ok: true };
  });

  r.on("DELETE", "/api/cache", () => {
    d.cache.clear();
    return { ok: true };
  });

  r.on("GET", "/api/events", (req) => streamEvents(req, d));

  /** Starts a webhook run; with `?wait=1` the reply carries the run's outcome. */
  const runHook = async (req: Request) => {
    const wf = d.workflows.get(req.params.workflowId!);
    if (!wf) throw new HttpError(404, "Workflow not found");
    if (!wf.enabled) throw new HttpError(409, "Workflow is disabled");
    const input = { body: (req.body ?? null) as Json, query: Object.fromEntries(req.query) as Json, receivedAt: new Date().toISOString() };
    const run = d.manager.start({ workflowId: wf.id, input, trigger: "webhook" });
    if (req.query.get("wait") === "1") {
      const outcome = await d.manager.waitFor(run.id);
      return { runId: run.id, ...outcome };
    }
    return { runId: run.id, status: "accepted" };
  };

  r.on("POST", "/hooks/:workflowId", runHook);

  // The secret in the path is the credential, so app.ts lets this route skip the Origin check.
  r.on("POST", "/hooks/:workflowId/:secret", async (req) => {
    const stored = d.workflows.hookSecret(req.params.workflowId!);
    const given = Buffer.from(req.params.secret!);
    if (!stored || given.length !== Buffer.byteLength(stored) || !timingSafeEqual(given, Buffer.from(stored))) throw new HttpError(401, "Invalid hook secret");
    return runHook(req);
  });

  r.on("GET", "/api/workflows/:id/trigger", (req) => {
    if (!d.workflows.get(req.params.id!)) throw new HttpError(404, "Workflow not found");
    return d.triggers?.status(req.params.id!) ?? { kind: "manual", lastCheckedAt: null, lastFiredAt: null, lastError: null, detail: {} };
  });

  r.on("GET", "/api/workflows/:id/hook-secret", (req) => {
    if (!d.workflows.get(req.params.id!)) throw new HttpError(404, "Workflow not found");
    return { exists: d.workflows.hookSecret(req.params.id!) !== null };
  });
  /** Creates or rotates; the full URL is returned this once and never again. */
  r.on("POST", "/api/workflows/:id/hook-secret", (req) => {
    const secret = randomBytes(32).toString("base64url");
    d.workflows.setHookSecret(req.params.id!, secret);
    return { url: `/hooks/${req.params.id}/${secret}` };
  });
  r.on("DELETE", "/api/workflows/:id/hook-secret", (req) => {
    d.workflows.setHookSecret(req.params.id!, null);
    return { removed: true };
  });

  return r;
}

/**
 * Server-sent events. With `runId`, first replays that run's journal after `after` (so a
 * reconnecting client misses nothing), then streams live events for it. Without `runId`,
 * streams every event and run-status change.
 */
function streamEvents(req: Request, d: ApiDeps): undefined {
  const { res } = req;
  const runId = req.query.get("runId");
  const after = Number(req.query.get("after")) || 0;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write(": connected\n\n");
  let lastSeq = after;
  if (runId) {
    for (const e of d.runs.events(runId, after)) {
      sse(res, "run-event", e);
      lastSeq = e.seq;
    }
  }
  const unsubscribe = d.manager.subscribe((m) => {
    if (m.kind === "event") {
      if (runId && m.event.runId !== runId) return;
      if (runId && m.event.seq <= lastSeq) return;
      sse(res, "run-event", m.event);
    } else if (!runId || m.run.id === runId) sse(res, "run", m.run);
  });
  const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
  req.raw.on("close", () => {
    clearInterval(ping);
    unsubscribe();
  });
  return undefined;
}
