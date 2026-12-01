/**
 * Typed API client and the live event subscription.
 */
import type { AiSettings, AiTestResult, Approval, CatalogStep, ComposeResult, FileDetail, FileSummary, Health, Insights, Json, JsonObject, RunDetail, RunEvent, Report, RunSummary, SecretSummary, TriggerStatus, WorkflowDetail, WorkflowGraph, WorkflowMemory, WorkflowSummary, Workflow, WorkflowVersion } from "./types.ts";
import type { WorkflowSpend } from "../../server/src/db/spend.ts";
import type { Explanation } from "../../server/src/ai/explain.ts";
import type { Check, Difference } from "../../server/src/runs/checks.ts";

export interface CheckResult {
  runId: string;
  status: string;
  error: string | null;
  differences: Difference[];
  usesModel: boolean;
}

/** Error with the HTTP status, so callers can special-case 409 conflicts. */
export class ApiError extends Error {
  status: number;
  /** Creates an error from a failed response. */
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Sends a JSON request and returns the parsed body, throwing ApiError on non-2xx. */
async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data as T;
}

/** All endpoints used by the board. */
export const api = {
  health: () => request<Health>("GET", "/api/health"),
  aiSettings: () => request<AiSettings>("GET", "/api/settings/ai"),
  saveAi: (body: { baseUrl: string; apiKey: string; model: string; slots: string }) => request<AiSettings>("PUT", "/api/settings/ai", body),
  testAi: (body: { baseUrl: string; apiKey: string; model: string }) => request<AiTestResult>("POST", "/api/settings/ai/test", body),
  clearAi: () => request<AiSettings>("DELETE", "/api/settings/ai"),
  steps: () => request<CatalogStep[]>("GET", "/api/steps"),
  workflows: () => request<WorkflowSummary[]>("GET", "/api/workflows"),
  workflow: (id: string) => request<WorkflowDetail>("GET", `/api/workflows/${id}`),
  createWorkflow: (body: { name: string; description?: string; graph?: WorkflowGraph }) => request<WorkflowDetail>("POST", "/api/workflows", body),
  updateWorkflow: (id: string, body: { name?: string; description?: string; graph?: WorkflowGraph; enabled?: boolean; expectedVersion?: number }) =>
    request<WorkflowDetail>("PUT", `/api/workflows/${id}`, body),
  deleteWorkflow: (id: string) => request<{ ok: true }>("DELETE", `/api/workflows/${id}`),
  duplicateWorkflow: (id: string) => request<WorkflowDetail>("POST", `/api/workflows/${id}/duplicate`),
  checks: (id: string) => request<{ allowed: boolean; checks: Check[] }>("GET", `/api/workflows/${id}/checks`),
  addCheck: (id: string, runId: string, name: string) => request<Check>("POST", `/api/workflows/${id}/checks`, { runId, name }),
  deleteCheck: (id: string, checkId: string) => request<{ deleted: boolean }>("DELETE", `/api/workflows/${id}/checks/${checkId}`),
  runCheck: (id: string, checkId: string) => request<CheckResult>("POST", `/api/workflows/${id}/checks/${checkId}/run`),
  explain: (runId: string, nodeId: string) => request<Explanation>("POST", `/api/runs/${runId}/explain`, { nodeId }),
  spend: () => request<WorkflowSpend[]>("GET", "/api/spend"),
  exportWorkflow: (id: string) => request<{ name: string }>("GET", `/api/workflows/${id}/export`),
  importWorkflow: (file: unknown) => request<{ workflow: Workflow; warnings: string[] }>("POST", "/api/workflows/import", file),
  versions: (id: string) => request<WorkflowVersion[]>("GET", `/api/workflows/${id}/versions`),
  restoreVersion: (id: string, version: number) => request<WorkflowDetail>("POST", `/api/workflows/${id}/versions/${version}/restore`),
  insights: (id: string) => request<Insights>("GET", `/api/workflows/${id}/insights`),
  runs: (workflowId: string) => request<RunSummary[]>("GET", `/api/workflows/${workflowId}/runs`),
  startRun: (workflowId: string, input: Json, useCache: boolean, model: string | null) => request<RunSummary>("POST", `/api/workflows/${workflowId}/runs`, { input, useCache, model }),
  run: (id: string) => request<RunDetail>("GET", `/api/runs/${id}`),
  cancelRun: (id: string) => request<{ ok: true }>("POST", `/api/runs/${id}/cancel`),
  forkRun: (id: string, nodeId: string) => request<RunSummary & { seededSteps: string[] }>("POST", `/api/runs/${id}/fork`, { nodeId }),
  decide: (runId: string, nodeId: string, decision: "approve" | "reject", comment: string) => request<{ ok: true }>("POST", `/api/runs/${runId}/approvals/${nodeId}`, { decision, comment }),
  report: (runId: string) => request<Report>("GET", `/api/runs/${runId}/report`),
  triggerStatus: (workflowId: string) => request<TriggerStatus>("GET", `/api/workflows/${workflowId}/trigger`),
  hookSecret: (workflowId: string) => request<{ exists: boolean }>("GET", `/api/workflows/${workflowId}/hook-secret`),
  createHookSecret: (workflowId: string) => request<{ url: string }>("POST", `/api/workflows/${workflowId}/hook-secret`),
  deleteHookSecret: (workflowId: string) => request<{ removed: true }>("DELETE", `/api/workflows/${workflowId}/hook-secret`),
  secrets: () => request<SecretSummary[]>("GET", "/api/secrets"),
  putSecret: (name: string, value: string) => request<SecretSummary>("PUT", `/api/secrets/${encodeURIComponent(name)}`, { value }),
  deleteSecret: (name: string) => request<{ deleted: true }>("DELETE", `/api/secrets/${encodeURIComponent(name)}`),
  approvals: (status?: string) => request<Approval[]>("GET", `/api/approvals${status ? `?status=${status}` : ""}`),
  compose: (description: string, model?: string, files: string[] = []) => request<ComposeResult>("POST", "/api/compose", { description, model, save: true, files }),
  files: async () => (await request<{ files: FileSummary[] }>("GET", "/api/files")).files,
  file: (name: string) => request<FileDetail>("GET", `/api/files/${encodeURIComponent(name)}`),
  /** Uploads raw bytes; `replace` must be set to overwrite a file of the same name. */
  uploadFile: async (name: string, file: File, replace: boolean): Promise<FileSummary> => {
    const res = await fetch(`/api/files/${encodeURIComponent(name)}?filename=${encodeURIComponent(file.name)}${replace ? "&replace=1" : ""}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: file });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
    return data as FileSummary;
  },
  saveFileText: (name: string, text: string) => request<FileSummary>("PUT", `/api/files/${encodeURIComponent(name)}/text`, { text }),
  renameFile: (name: string, to: string) => request<FileSummary>("POST", `/api/files/${encodeURIComponent(name)}/rename`, { to }),
  deleteFile: (name: string) => request<{ ok: true }>("DELETE", `/api/files/${encodeURIComponent(name)}`),
  fileDownloadUrl: (name: string) => `/api/files/${encodeURIComponent(name)}/download`,
  draftSchema: (description: string, file?: string, model?: string) => request<{ schema: JsonObject }>("POST", "/api/files/draft-schema", { description, file, model }),
  layout: (graph: WorkflowGraph) => request<WorkflowGraph>("POST", "/api/layout", { graph }),
  memory: (workflowId: string) => request<WorkflowMemory>("GET", `/api/workflows/${workflowId}/memory`),
  forgetMemory: (workflowId: string, key: string) => request<{ ok: true }>("DELETE", `/api/workflows/${workflowId}/memory/${encodeURIComponent(key)}`),
  forgetSeen: (workflowId: string, stepId: string) => request<{ ok: true }>("DELETE", `/api/workflows/${workflowId}/seen/${encodeURIComponent(stepId)}`),
  clearCache: () => request<{ ok: true }>("DELETE", "/api/cache"),
};

/** Messages delivered by the live stream. `resync` means events may have been missed. */
export type LiveMessage = { kind: "event"; event: RunEvent } | { kind: "run"; run: RunSummary } | { kind: "resync" };

/**
 * Subscribes to server-sent events (all runs) and returns a function that closes the stream.
 * EventSource retries network drops by itself but gives up for good after an HTTP error (a dev
 * proxy answers 502 while the server restarts), so a closed stream is reopened with backoff and
 * listeners get `resync` to refetch whatever they show.
 */
export function subscribeLive(onMessage: (m: LiveMessage) => void): () => void {
  let es: EventSource | null = null;
  let stopped = false;
  let delay = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Opens one EventSource and wires its handlers. */
  const connect = (isRetry: boolean) => {
    es = new EventSource("/api/events");
    es.onopen = () => {
      delay = 1000;
      if (isRetry) onMessage({ kind: "resync" });
    };
    es.onerror = () => {
      if (stopped || !es || es.readyState !== EventSource.CLOSED) return;
      timer = setTimeout(() => connect(true), delay);
      delay = Math.min(delay * 2, 15_000);
    };
    es.addEventListener("run-event", (e) => onMessage({ kind: "event", event: JSON.parse((e as MessageEvent).data) as RunEvent }));
    es.addEventListener("run", (e) => onMessage({ kind: "run", run: JSON.parse((e as MessageEvent).data) as RunSummary }));
  };
  connect(false);
  return () => {
    stopped = true;
    clearTimeout(timer);
    es?.close();
  };
}
