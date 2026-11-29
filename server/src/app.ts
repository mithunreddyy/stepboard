/**
 * Composition root: wires database, repositories, registry, AI provider, run manager, cron
 * ticker, API and static file serving into one HTTP server. Tests call `createApp` directly.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import type { AiProvider } from "./ai/provider.ts";
import { openDatabase } from "./db/database.ts";
import { ApprovalRepo, RunRepo, SqliteStepCache, StatsRepo, WorkflowRepo } from "./db/repositories.ts";
import type { WorkflowGraph } from "./engine/types.ts";
import { createApi } from "./http/api.ts";
import { sendJson } from "./http/router.ts";
import { RunManager } from "./runs/run-manager.ts";
import { createRegistry } from "./steps/registry.ts";
import { CronTicker } from "./triggers/cron.ts";

/** Options for building the app. */
export interface AppOptions {
  dbPath: string;
  ai: AiProvider;
  /** Folder of example `.json` workflows imported on first start (empty database only). */
  examplesDir?: string;
  /** Built board UI to serve (web/dist). */
  staticDir?: string;
  concurrency?: number;
  cron?: boolean;
  composerModel?: string;
}

/** Content types for the static files Vite produces. */
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

/** Serves a file from the built UI, falling back to index.html for client-side routes. */
function serveStatic(dir: string, urlPath: string, res: import("node:http").ServerResponse): boolean {
  const safe = normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, "");
  let file = join(dir, safe);
  if (file !== dir && !file.startsWith(dir + sep)) return false;
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(dir, "index.html");
  if (!existsSync(file)) return false;
  const body = readFileSync(file);
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": file.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable" });
  res.end(body);
  return true;
}

/** Imports example workflows when the database has none. Examples may reference each other by id. */
function seedExamples(workflows: WorkflowRepo, dir: string): void {
  if (!existsSync(dir) || workflows.list().length) return;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    try {
      const data = JSON.parse(readFileSync(join(dir, f), "utf8")) as { id?: string; name: string; description?: string; graph: WorkflowGraph };
      workflows.create(data);
    } catch (err) {
      console.warn(`Skipping example ${f}: ${(err as Error).message}`);
    }
  }
}

/**
 * True when a request has no Origin (curl, server-to-server webhooks) or comes from a page served
 * on this machine. Anything else is a browser page on another site.
 */
export function isLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/** Builds the full application. Nothing listens until `server.listen` is called. */
export function createApp(opts: AppOptions) {
  const db = openDatabase(opts.dbPath);
  const workflows = new WorkflowRepo(db);
  const runs = new RunRepo(db);
  const approvals = new ApprovalRepo(db);
  const stats = new StatsRepo(db);
  const cache = new SqliteStepCache(db);
  const registry = createRegistry();
  const manager = new RunManager({ workflows, runs, approvals, stats, cache, registry, ai: opts.ai, concurrency: opts.concurrency });
  if (opts.examplesDir) seedExamples(workflows, opts.examplesDir);
  const recovered = manager.recover();

  const api = createApi({ workflows, runs, approvals, cache, manager, registry, ai: opts.ai, composerModel: opts.composerModel });
  const ticker = new CronTicker(
    () =>
      workflows
        .list()
        .filter((w) => w.enabled)
        .flatMap((w) => {
          const t = w.graph.nodes.find((n) => n.type === "trigger");
          return t?.config.kind === "schedule" && typeof t.config.cron === "string" && t.config.cron.trim() ? [{ workflowId: w.id, cron: t.config.cron }] : [];
        }),
    (workflowId, at) => {
      try {
        // Nobody supplies input on a schedule, so start from the trigger's sample input.
        const sample = workflows.get(workflowId)?.graph.nodes.find((n) => n.type === "trigger")?.config.sampleInput;
        const base = sample && typeof sample === "object" && !Array.isArray(sample) ? sample : {};
        manager.start({ workflowId, input: { ...base, scheduledAt: at.toISOString() }, trigger: "schedule" });
      } catch (err) {
        console.error(`Scheduled run of ${workflowId} failed to start:`, err);
      }
    },
  );
  if (opts.cron !== false) ticker.start();

  const server: Server = createServer(async (req, res) => {
    try {
      // Binding to 127.0.0.1 stops other machines, not other web pages: a site open in your
      // browser could still POST here. Browsers send Origin on such requests, so reject foreign ones.
      if (req.method !== "GET" && req.method !== "HEAD" && !isLocalOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Cross-site requests are not allowed" });
        return;
      }
      if (await api.handle(req, res)) return;
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "GET" && opts.staticDir && !path.startsWith("/api/") && serveStatic(opts.staticDir, path, res)) return;
      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
    }
  });

  /** Stops the ticker, interrupts active runs and closes the database. */
  async function close(): Promise<void> {
    ticker.stop();
    await manager.shutdown();
    // close() waits for open sockets; SSE streams never end on their own, so drop them first.
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections();
    await closed;
    db.close();
  }

  return { server, manager, workflows, runs, approvals, registry, recovered, ticker, close };
}
