/**
 * HTTP Request step, the generic integration point (no connector catalogue, no credentials
 * stored in StepBoard; put tokens in the run input or environment-specific workflows).
 */
import { toText } from "../engine/expression.ts";
import type { StepDefinition } from "../engine/step-definition.ts";
import { isTransientStatus, retryAfterMs, StepError } from "../engine/step-error.ts";
import type { Json, JsonObject } from "../engine/types.ts";

/** Response bodies above this size are truncated to keep the journal small. */
const MAX_BODY_CHARS = 200_000;

/** Makes one HTTP(S) call with templated URL, headers and body. */
export const httpStep: StepDefinition = {
  type: "http",
  label: "HTTP Request",
  category: "Integration",
  description: "Calls a URL. Outputs status, headers and body (parsed as JSON when possible). Non-2xx responses fail the step unless 'Allow any status' is on.",
  fields: [
    { key: "method", label: "Method", kind: "select", options: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
    { key: "url", label: "URL", kind: "text", template: true },
    { key: "headers", label: "Headers", kind: "json", template: true },
    { key: "body", label: "Body (JSON)", kind: "json", template: true },
    { key: "allowAnyStatus", label: "Allow any status", kind: "boolean" },
    { key: "cache", label: "Cache GET responses", kind: "boolean" },
  ],
  defaults: () => ({ method: "GET", url: "https://api.github.com/repos/{{ input.repo }}", headers: {}, body: null, allowAnyStatus: false, cache: false }),
  handles: () => null,
  // Only idempotent GETs may be memoised, and only when the author asks for it.
  cacheable: (node) => node.config.cache === true && toText(node.config.method || "GET").toUpperCase() === "GET",
  retryable: true,
  baseWeightMs: 600,
  outputFields: () => ["status", "ok", "headers", "body"],
  /** Performs the request and normalises the response into JSON. */
  async run(config, ctx) {
    const method = toText(config.method || "GET").toUpperCase();
    const url = toText(config.url);
    if (!/^https?:\/\//i.test(url)) throw new Error(`URL must start with http:// or https:// (got '${url}')`);
    const headers: Record<string, string> = {};
    if (config.headers && typeof config.headers === "object" && !Array.isArray(config.headers)) {
      for (const [k, v] of Object.entries(config.headers as JsonObject)) headers[k] = toText(v);
    }
    const hasBody = config.body !== null && config.body !== undefined && config.body !== "" && method !== "GET";
    if (hasBody && !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
    if (!Object.keys(headers).some((h) => h.toLowerCase() === "user-agent")) headers["user-agent"] = "StepBoard/1.0";

    // Only a GET is retried on its own: repeating a POST could send the same thing twice.
    const safe = method === "GET";
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: hasBody ? (typeof config.body === "string" ? config.body : JSON.stringify(config.body)) : undefined,
        signal: ctx.signal,
      });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      const cause = (err as { cause?: { code?: string } }).cause?.code;
      throw new StepError(`${method} ${url} could not connect${cause ? ` (${cause})` : ""}`, { transient: safe });
    }
    let text = await res.text();
    if (text.length > MAX_BODY_CHARS) {
      ctx.log(`Body truncated from ${text.length} characters`);
      text = text.slice(0, MAX_BODY_CHARS);
    }
    let body: Json = text;
    try {
      body = JSON.parse(text) as Json;
    } catch {
      /* not JSON: keep text */
    }
    ctx.log(`${method} ${url} → ${res.status}`);
    if (!res.ok && config.allowAnyStatus !== true) throw new StepError(`HTTP ${res.status} ${res.statusText}`, { status: res.status, transient: safe && isTransientStatus(res.status), retryAfterMs: retryAfterMs(res.headers) });
    return { output: { status: res.status, ok: res.ok, headers: Object.fromEntries(res.headers.entries()), body } };
  },
};
