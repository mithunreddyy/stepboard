/**
 * A minimal HTTP router on `node:http`: method + path patterns with `:params`, JSON bodies,
 * JSON responses, and error mapping. Small on purpose: the server has no runtime dependencies.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/** Parsed request handed to route handlers. */
export interface Request {
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: unknown;
  raw: IncomingMessage;
  res: ServerResponse;
}

/** A handler returns a JSON-able value (sent with 200) or `undefined` if it wrote the response itself. */
export type Handler = (req: Request) => unknown | Promise<unknown>;

/** Error carrying an HTTP status. */
export class HttpError extends Error {
  status: number;
  /** The status becomes the HTTP response code in Router.handle. */
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Compiled route. */
interface Route {
  method: string;
  regex: RegExp;
  keys: string[];
  handler: Handler;
  opts: RouteOptions;
}

/** Per-route options. With `rawBody`, the body is a Buffer of at most that many bytes. */
export interface RouteOptions {
  rawBody?: number;
  /** Message for a raw body over the limit. */
  tooLarge?: string;
}

/** Reads a raw body, refusing more than `max` bytes. */
async function readRaw(req: IncomingMessage, max: number, tooLarge: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, tooLarge);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Largest accepted request body. */
const MAX_BODY = 2 * 1024 * 1024;

/** Reads and JSON-parses a request body (empty → undefined). */
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "Request body too large");
    chunks.push(chunk as Buffer);
  }
  if (!size) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  const type = req.headers["content-type"] ?? "";
  if (type.includes("application/json") || /^[\s]*[{[]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, "Body is not valid JSON");
    }
  }
  return text;
}

/** Writes a JSON response. */
export function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value ?? null);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  res.end(body);
}

/** Registers routes and dispatches requests to them. */
export class Router {
  private routes: Route[] = [];

  /** Adds a route. Pattern segments starting with ':' capture parameters. */
  on(method: string, pattern: string, handler: Handler, opts: RouteOptions = {}): this {
    const keys: string[] = [];
    const source = pattern.replace(/\/:([A-Za-z_]+)/g, (_m, k: string) => {
      keys.push(k);
      return "/([^/]+)";
    });
    this.routes.push({ method, regex: new RegExp(`^${source}/?$`), keys, handler, opts });
    return this;
  }

  /**
   * Handles a request if a route matches. Returns false when nothing matched (so the caller
   * can fall back to static files).
   */
  async handle(raw: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(raw.url ?? "/", "http://localhost");
    const method = raw.method ?? "GET";
    for (const route of this.routes) {
      if (route.method !== method) continue;
      const m = route.regex.exec(url.pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
      try {
        const body = method === "GET" || method === "HEAD" ? undefined : route.opts.rawBody ? await readRaw(raw, route.opts.rawBody, route.opts.tooLarge ?? "Request body too large") : await readBody(raw);
        const result = await route.handler({ method, path: url.pathname, params, query: url.searchParams, headers: raw.headers, body, raw, res });
        if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
      } catch (err) {
        const status = (err as { status?: number }).status ?? 500;
        if (status >= 500) console.error(err);
        if (!res.headersSent) sendJson(res, status, { error: (err as Error).message });
        else res.end();
      }
      return true;
    }
    return false;
  }
}
