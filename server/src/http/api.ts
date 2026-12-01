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
 *   POST   /api/runs/:id/explain               ask the model why a step failed {nodeId}
 *   POST   /api/runs/:id/approvals/:nodeId     decide {decision, comment?}
 *   GET    /api/approvals?status=pending       inbox
 *   POST   /api/compose                        AI Composer {description, model?, save?, files?}
 *   POST   /api/layout                         auto-layout {graph}
 *   DELETE /api/cache                          clear memo cache
 *   GET    /api/events?runId=&after=           server-sent events (journal replay + live)
 *   GET    /api/files                          Files library, with the workflows using each file
 *   GET    /api/files/:name                    one file: metadata, text, parsed preview
 *   PUT    /api/files/:name?filename=&replace=1  upload or replace (raw bytes, up to 10 MB)
 *   PUT    /api/files/:name/text               save hand-edited text {text}
 *   POST   /api/files/:name/rename             rename {to}; updates workflows that use it
 *   DELETE /api/files/:name                    delete
 *   GET    /api/files/:name/download           original bytes
 *   POST   /api/files/draft-schema             propose Read file fields {description, file?, model?}
 *   GET    /api/workflows/:id/checks           saved tests; POST {runId, name?} adds one
 *   POST   /api/workflows/:id/checks/:id/run    run one and report what differs
 *   GET    /api/spend                          time and AI tokens by workflow and step
 *   GET    /api/workflows/:id/export            the workflow as a file
 *   POST   /api/workflows/import                add a workflow from such a file
 *   GET    /api/workflows/:id/versions          earlier graphs, with what changed since
 *   POST   /api/workflows/:id/versions/:version/restore
 *   POST   /hooks/:workflowId[?wait=1]         webhook trigger
 */
import { exportWorkflow, graphChanges } from "../engine/share.ts";
import { explainFailure } from "../ai/explain.ts";
import { differences, type CheckRepo } from "../runs/checks.ts";
import type { WorkflowSpend } from "../db/spend.ts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import { composeWorkflow, filePreview, canDryRun } from "../ai/composer.ts";
import { OpenAICompatibleProvider, type AiProvider } from "../ai/provider.ts";
import { validateGraph } from "../engine/graph.ts";
import { autoLayout } from "../engine/layout.ts";
import type { StepRegistry } from "../engine/step-definition.ts";
import type { Json, WorkflowGraph } from "../engine/types.ts";
import type { ApprovalRepo, MemoryRepo, RunRepo, SecretRepo, SeenRepo, SqliteStepCache, TriggerStateRepo, WorkflowRepo, AiSettings, SettingsRepo } from "../db/repositories.ts";
import type { TriggerHub } from "../triggers/hub.ts";
import { toCsv } from "../report/csv.ts";
import { toLatex } from "../report/latex.ts";
import { toMarkdown } from "../report/markdown.ts";
import { buildReport, firstTable } from "../report/model.ts";
import { compilePdf } from "../report/pdf.ts";
import type { RunManager } from "../runs/run-manager.ts";
import { DRAFT_SAMPLE_CHARS, draftSchema } from "../files/draft.ts";
import type { ModelLane } from "../engine/lane.ts";
import { MAX_FILE_BYTES, type FileRepo } from "../files/repo.ts";
import { describeCatalog } from "../steps/registry.ts";
import { HttpError, Router, type Request } from "./router.ts";

/** Dependencies of the API layer. */
export interface ApiDeps {
  checks: CheckRepo;
  spend(): WorkflowSpend[];
  spend(): WorkflowSpend[];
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
  settings: SettingsRepo;
  /** Saves (or with null, forgets) the board's AI settings and switches provider. */
  saveAi: (value: AiSettings | null) => void;
  /** Path of a TeX engine for report PDFs, or null when none is installed. */
  pdfEngine?: string | null;
  files?: FileRepo;
  /** The provider for the Composer and Draft fields (top priority in the model lane). */
  composerAi?: AiProvider;
  /** The shared model lane, so the Composer's test runs wait with their timers paused. */
  lane?: ModelLane;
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
  if (g.files !== undefined && (!Array.isArray(g.files) || !g.files.every((f) => typeof f === "string"))) throw new HttpError(400, "graph.files must be a list of file names");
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

/** A model on this machine answers one request at a time; a hosted service takes several. */
export const defaultSlots = (baseUrl: string) => (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(baseUrl) ? 1 : 4);

/** What the board may know about the AI setup: never the key itself. */
function aiSettingsView(d: ApiDeps) {
  const saved = d.settings.ai();
  return saved
    ? { source: "saved" as const, baseUrl: saved.baseUrl, model: saved.model, slots: saved.slots ?? defaultSlots(saved.baseUrl), keyTail: saved.apiKey.length > 8 ? saved.apiKey.slice(-4) : saved.apiKey ? "set" : "" }
    : { source: "environment" as const, baseUrl: "", model: d.ai.defaultModel, slots: null, keyTail: "" };
}

/** Reads settings from a request. A stored key is only ever reused for the address it was saved with. */
function aiSettingsFrom(d: ApiDeps, body: unknown): AiSettings {
  const b = obj(body);
  const baseUrl = String(b.baseUrl ?? "").trim().replace(/\/+$/, "");
  const model = String(b.model ?? "").trim();
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HttpError(400, "Enter the server address, starting with https://");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new HttpError(400, "A key is only sent over https:// (http:// works for this machine)");
  let apiKey = String(b.apiKey ?? "").trim();
  const saved = d.settings.ai();
  if (!apiKey && saved?.apiKey) {
    if (saved.baseUrl !== baseUrl) throw new HttpError(400, "Enter the key again for the new address");
    apiKey = saved.apiKey;
  }
  const slots = b.slots === undefined || b.slots === "" ? (saved?.baseUrl === baseUrl ? saved.slots : undefined) ?? defaultSlots(baseUrl) : Number(b.slots);
  if (!Number.isInteger(slots) || slots < 1 || slots > 16) throw new HttpError(400, "Requests at once must be a whole number from 1 to 16");
  return { baseUrl, model, apiKey, slots };
}

function addAiSettingsRoutes(r: Router, d: ApiDeps): void {
  r.on("GET", "/api/settings/ai", () => aiSettingsView(d));
  r.on("PUT", "/api/settings/ai", (req) => {
    const next = aiSettingsFrom(d, req.body);
    if (!next.model) throw new HttpError(400, "Choose a model");
    d.saveAi(next);
    return aiSettingsView(d);
  });
  r.on("DELETE", "/api/settings/ai", () => {
    d.saveAi(null);
    return aiSettingsView(d);
  });
  // Tries the settings without saving them. With a model named, one tiny chat proves the key works
  // (some services list their models to anyone).
  r.on("POST", "/api/settings/ai/test", async (req) => {
    const next = aiSettingsFrom(d, req.body);
    const provider = new OpenAICompatibleProvider(next.baseUrl, next.model, next.apiKey);
    try {
      const models = await provider.fetchModels();
      if (next.model) await provider.chat({ prompt: "Reply with the word ok.", signal: AbortSignal.timeout(30_000) });
      return { ok: true, models, chatted: !!next.model };
    } catch (err) {
      return { ok: false, models: [], error: (err as Error).message };
    }
  });
}

/** Writes one SSE frame. */
function sse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Builds the router with every API route. */
export function createApi(d: ApiDeps): Router {
  const r = new Router();
  /** Validates a graph, including that every `secrets.x` it reads exists. */
  const check = (graph: WorkflowGraph) => validateGraph(graph, d.registry, d.secrets ? new Set(d.secrets.list().map((s) => s.name)) : undefined, d.files ? new Set(d.files.list().map((f) => f.name)) : undefined);
  /** Re-syncs trigger sources after a workflow is created, edited or deleted; passes the value through. */
  const changed = <T,>(value: T): T => {
    d.triggers?.sync();
    return value;
  };

  addAiSettingsRoutes(r, d);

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
    return buildReport(run, d.runs.events(run.id), d.workflows.get(run.workflowId)?.name ?? run.workflowId, { childEvents: d.runs.descendantEvents(run.id), ...(allRows ? { maxRows: Number.POSITIVE_INFINITY } : {}) });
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
    d.files?.gc();
    changed(null);
    return { ok: true };
  });

  r.on("POST", "/api/workflows/:id/duplicate", (req) => {
    const wf = d.workflows.get(req.params.id!);
    if (!wf) throw new HttpError(404, "Workflow not found");
    return changed(d.workflows.create({ name: `${wf.name} (copy)`, description: wf.description, graph: wf.graph }));
  });

  /** Tests run the workflow for real, so only one that changes nothing outside may have them. */
  const testable = (id: string) => {
    const wf = d.workflows.get(id);
    if (!wf) throw new HttpError(404, "Workflow not found");
    return { wf, allowed: canDryRun(wf.graph, true) };
  };

  r.on("GET", "/api/workflows/:id/checks", (req) => {
    const { wf, allowed } = testable(req.params.id!);
    return { allowed, checks: d.checks.list(wf.id) };
  });

  r.on("POST", "/api/workflows/:id/checks", (req) => {
    const { wf, allowed } = testable(req.params.id!);
    const b = obj(req.body);
    const run = d.runs.get(String(b.runId ?? ""));
    if (!allowed) throw new HttpError(409, "This workflow has steps that change things outside it, so it can't be tested");
    if (!run || run.workflowId !== wf.id || run.status !== "succeeded") throw new HttpError(409, "Save a test from a run of this workflow that succeeded");
    return d.checks.add(wf.id, String(b.name || `Run of ${run.startedAt.slice(0, 10)}`).slice(0, 80), run.input, run.output);
  });

  r.on("DELETE", "/api/workflows/:id/checks/:checkId", (req) => ({ deleted: d.checks.delete(req.params.id!, req.params.checkId!) }));

  r.on("POST", "/api/workflows/:id/checks/:checkId/run", async (req) => {
    const { wf, allowed } = testable(req.params.id!);
    const check = d.checks.list(wf.id).find((c) => c.id === req.params.checkId);
    if (!check) throw new HttpError(404, "Test not found");
    if (!allowed) throw new HttpError(409, "This workflow now has steps that change things outside it, so its tests don't run");
    // Without the cache, so a changed or drifting model shows up.
    const run = d.manager.start({ workflowId: wf.id, input: check.input, trigger: "check", useCache: false });
    const outcome = await d.manager.waitFor(run.id);
    return {
      runId: run.id,
      status: outcome.status,
      error: outcome.error ?? null,
      differences: outcome.status === "succeeded" ? differences(check.expected, outcome.output) : [],
      usesModel: wf.graph.nodes.some((n) => d.registry.get(n.type)?.usesModel),
    };
  });

  r.on("GET", "/api/spend", () => d.spend());

  r.on("GET", "/api/workflows/:id/export", (req) => {
    const wf = d.workflows.get(req.params.id!);
    if (!wf) throw new HttpError(404, "Workflow not found");
    return exportWorkflow(wf, d.secrets?.all() ?? {});
  });

  r.on("POST", "/api/workflows/import", (req) => {
    const b = obj(req.body);
    if (typeof b.name !== "string" || !b.name.trim()) throw new HttpError(400, "This file isn't a workflow: it has no name");
    const graph = asGraph(b.graph);
    const wanted = typeof b.id === "string" && /^[\w-]{1,64}$/.test(b.id) && !d.workflows.get(b.id) ? b.id : undefined;
    let wf = d.workflows.create({ id: wanted, name: b.name.trim(), description: String(b.description ?? ""), graph });
    // Something that starts by itself waits to be switched on, so a file can't act just by arriving.
    const trigger = graph.nodes.find((n) => n.type === "trigger")?.config.kind;
    const off = b.enabled === false || (!!trigger && trigger !== "manual");
    if (off) wf = d.workflows.update(wf.id, { enabled: false });
    changed(wf);
    const warnings = check(graph).filter((i) => i.level === "error").map((i) => i.message);
    for (const n of graph.nodes) if (n.type === "map" && n.config.workflowId && !d.workflows.get(String(n.config.workflowId))) warnings.push(`'${n.name}' runs a workflow that isn't here (${String(n.config.workflowId)})`);
    if (off && trigger && trigger !== "manual") warnings.push("Its trigger is switched off. Turn it on once you have read its steps.");
    return { workflow: wf, warnings };
  });

  r.on("GET", "/api/workflows/:id/versions", (req) => {
    const wf = d.workflows.get(req.params.id!);
    if (!wf) throw new HttpError(404, "Workflow not found");
    return d.workflows.versions(wf.id).map((v) => ({ version: v.version, savedAt: v.savedAt, steps: v.graph.nodes.length, ...graphChanges(v.graph, wf.graph) }));
  });

  r.on("POST", "/api/workflows/:id/versions/:version/restore", (req) => {
    const wf = d.workflows.restoreVersion(req.params.id!, Number(req.params.version));
    changed(wf);
    return { ...wf, issues: check(wf.graph) };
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

  r.on("POST", "/api/runs/:id/explain", async (req) => {
    const nodeId = String(obj(req.body).nodeId ?? "");
    const run = d.runs.get(req.params.id!);
    if (!run) throw new HttpError(404, "Run not found");
    const events = d.runs.events(run.id);
    const node = run.graph.nodes.find((n) => n.id === nodeId);
    const def = node && d.registry.get(node.type);
    if (!node || !def || !events.some((e) => e.type === "step.failed" && e.nodeId === nodeId && !e.data?.cancelled)) throw new HttpError(409, "That step didn't fail in this run");
    const model = d.composerModel && (await d.ai.listModels()).includes(d.composerModel) ? d.composerModel : undefined;
    try {
      return await explainFailure({ graph: run.graph, node, def, events, ai: d.composerAi ?? d.ai, model, signal: AbortSignal.timeout(120_000) });
    } catch (err) {
      throw new HttpError(502, (err as Error).message);
    }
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
    const names = Array.isArray(b.files) ? b.files.filter((f): f is string => typeof f === "string") : [];
    for (const name of names) fileOr404(name, 400);
    const frozen = names.length ? files().current(names) : undefined;
    const composerFiles = frozen ? Object.values(frozen).map((f) => ({ name: f.name, type: f.type, preview: filePreview(f.type, f.text) })) : undefined;
    const result = await composeWorkflow(description, d.composerAi ?? d.ai, d.registry, { lane: d.lane, rawAi: d.ai, model, signal: AbortSignal.timeout(300_000), files: composerFiles, frozen });
    if (b.save) {
      const wf = changed(d.workflows.create({ name: result.name, description: result.description, graph: result.graph }));
      return { ...result, workflow: wf };
    }
    return result;
  });

  r.on("POST", "/api/layout", (req) => autoLayout(asGraph(obj(req.body).graph)));

  const files = (): FileRepo => {
    if (!d.files) throw new HttpError(404, "Files are not available");
    return d.files;
  };
  const fileOr404 = (name: string, status = 404) => {
    const meta = files().get(name);
    if (!meta) throw new HttpError(status, `File '${name}' is not in the library`);
    return meta;
  };
  const usedBy = (name: string) => d.workflows.list().filter((w) => w.graph.files?.includes(name)).map((w) => ({ id: w.id, name: w.name }));
  r.on("GET", "/api/files", () => ({ files: files().list().map((f) => ({ ...f, usedBy: usedBy(f.name) })) }));
  r.on("GET", "/api/files/:name", (req) => {
    const meta = fileOr404(req.params.name!);
    const { text, data } = files().text(meta.name)!;
    return { ...meta, usedBy: usedBy(meta.name), text, preview: Array.isArray(data) && meta.type === "csv" ? data.slice(0, 20) : data };
  });
  r.on(
    "PUT",
    "/api/files/:name",
    (req) => {
      const filename = req.query.get("filename") ?? "";
      if (!filename) throw new HttpError(400, "Add ?filename= with the original file name");
      const meta = files().put(req.params.name!, filename, new Uint8Array(req.body as Buffer), { replace: req.query.get("replace") === "1" });
      changed(null);
      return meta;
    },
    { rawBody: MAX_FILE_BYTES, tooLarge: "File is larger than 10 MB" },
  );
  r.on("PUT", "/api/files/:name/text", (req) => {
    const text = obj(req.body).text;
    if (typeof text !== "string") throw new HttpError(400, "text must be a string");
    return files().saveText(fileOr404(req.params.name!).name, text);
  });
  r.on("POST", "/api/files/:name/rename", (req) => {
    const from = req.params.name!;
    const to = String(obj(req.body).to ?? "");
    files().rename(from, to);
    for (const w of d.workflows.list()) {
      if (!w.graph.files?.includes(from)) continue;
      // The Read file step's File is a choice, not a template, so it follows the rename too.
      const nodes = w.graph.nodes.map((n) => (n.type === "read_file" && n.config.file === from ? { ...n, config: { ...n.config, file: to } } : n));
      changed(d.workflows.update(w.id, { graph: { ...w.graph, nodes, files: w.graph.files.map((f) => (f === from ? to : f)) } }));
    }
    return fileOr404(to);
  });
  r.on("DELETE", "/api/files/:name", (req) => {
    if (!files().delete(req.params.name!)) throw new HttpError(404, `File '${req.params.name}' is not in the library`);
    return { ok: true };
  });
  r.on("POST", "/api/files/draft-schema", async (req) => {
    const b = obj(req.body);
    const description = String(b.description ?? "").trim();
    if (!description) throw new HttpError(400, "Describe what to get out of the file first");
    const sample = typeof b.file === "string" && b.file ? files().text(fileOr404(b.file).name)!.text.slice(0, DRAFT_SAMPLE_CHARS) : undefined;
    try {
      return { schema: await draftSchema(d.composerAi ?? d.ai, description, { sample, model: typeof b.model === "string" && b.model ? b.model : undefined }) };
    } catch (err) {
      throw new HttpError(422, (err as Error).message);
    }
  });
  r.on("GET", "/api/files/:name/download", (req) => {
    const meta = fileOr404(req.params.name!);
    const bytes = files().bytes(meta.name);
    if (!bytes) throw new HttpError(404, "The original file is missing");
    req.res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length, "content-disposition": `attachment; filename="${meta.originalName.replace(/["\\\r\n]/g, "_")}"`, "cache-control": "no-store" });
    req.res.end(bytes);
    return undefined;
  });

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
    const status = d.triggers?.status(req.params.id!) ?? { kind: "manual", lastCheckedAt: null, lastFiredAt: null, lastError: null, detail: {} };
    const skippedAt = d.manager.lastSkipped(req.params.id!);
    return skippedAt ? { ...status, detail: { ...status.detail, skippedAt } } : status;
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
