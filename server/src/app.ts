/**
 * Composition root: wires database, repositories, registry, AI provider, run manager, cron
 * ticker, API and static file serving into one HTTP server. Tests call `createApp` directly.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { OpenAICompatibleProvider, SwitchableProvider, type AiProvider } from "./ai/provider.ts";
import { listBackups, takeBackup, type Backup, type BackupKind } from "./db/backup.ts";
import { openDatabase } from "./db/database.ts";
import { spend } from "./db/spend.ts";
import { CheckRepo } from "./runs/checks.ts";
import { hasSealed, PLAIN, sealStored, vault } from "./db/vault.ts";
import { cacheSize, DEFAULT_RETENTION, prune, type Retention } from "./db/retention.ts";
import { ApprovalRepo, MemoryRepo, RunRepo, SecretRepo, SeenRepo, SettingsRepo, SqliteStepCache, StatsRepo, TriggerStateRepo, WorkflowRepo } from "./db/repositories.ts";
import type { WorkflowGraph } from "./engine/types.ts";
import { FileRepo } from "./files/repo.ts";
import { createApi, defaultSlots } from "./http/api.ts";
import { sendJson } from "./http/router.ts";
import { RunManager, SkippedError } from "./runs/run-manager.ts";
import { lanedProvider } from "./ai/laned.ts";
import { ModelLane } from "./engine/lane.ts";
import { createRegistry } from "./steps/registry.ts";
import { TriggerHub, type TriggerContext, type TriggerSource } from "./triggers/hub.ts";
import { findEngine } from "./report/pdf.ts";
import { FailureTrigger } from "./triggers/failure.ts";
import { FolderTrigger } from "./triggers/folder.ts";
import { PageTrigger } from "./triggers/page.ts";
import { ScheduleTrigger } from "./triggers/schedule.ts";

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
  /** TeX engine for report PDFs; undefined looks one up on PATH, null turns PDFs off. */
  pdfEngine?: string | null;
  /** Model requests served at once across all runs (match OLLAMA_NUM_PARALLEL); default 1. A saved AI service has its own. */
  modelSlots?: number;
  /** How much history and cache to keep. */
  retention?: Partial<Retention>;
  /** Folder for uploaded files' bytes; defaults to `files/` beside the database. */
  filesDir?: string;
  /** Host names to answer to besides localhost (a LAN name, a tunnel's domain). */
  allowedHosts?: string[];
  /** Where backups go and how many routine ones to keep (0 turns them off). Never for `:memory:`. */
  backups?: { dir?: string; keep?: number };
  /**
   * Supplies the key that encrypts secrets; `mayCreate` is false when the database already holds
   * encrypted values. Without it values are stored as they are (tests, previews).
   */
  secretKey?: (mayCreate: boolean) => Buffer;
}

/** `/hooks/<workflow id>/<secret>`: the one route other sites' pages may call. */
const SECRET_HOOK = /^\/hooks\/[^/]+\/[^/]+$/;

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
type Example = { id?: string; name: string; description?: string; graph: WorkflowGraph; enabled?: boolean };

/** The example workflows in `dir`, in file order; unreadable files are skipped with a warning. */
function readExamples(dir: string): Example[] {
  if (!existsSync(dir)) return [];
  const out: Example[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as Example);
    } catch (err) {
      console.warn(`Skipping example ${f}: ${(err as Error).message}`);
    }
  }
  return out;
}

/** Creates one example; `"enabled": false` in its file keeps its trigger off. */
function createExample(workflows: WorkflowRepo, e: Example): void {
  const { enabled, ...data } = e;
  const wf = workflows.create(data);
  if (enabled === false) workflows.update(wf.id, { enabled: false });
}

/** Loads every example into an empty database. */
function seedExamples(workflows: WorkflowRepo, dir: string): void {
  if (workflows.list().length) return;
  for (const e of readExamples(dir)) createExample(workflows, e);
}

/** Adds the examples with these ids that the database lacks; returns the ids it created. */
export function addExamples(workflows: WorkflowRepo, dir: string, ids: string[]): string[] {
  const added: string[] = [];
  for (const e of readExamples(dir)) {
    if (!e.id || !ids.includes(e.id) || workflows.get(e.id)) continue;
    createExample(workflows, e);
    added.push(e.id);
  }
  return added;
}

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/** The name in a Host header without its port, lower-cased; null when it cannot be read. */
function hostName(header: string | undefined): string | null {
  if (!header) return null;
  try {
    return new URL(`http://${header}`).hostname;
  } catch {
    return null;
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
  const filesDir = opts.filesDir ?? join(dirname(opts.dbPath), "files");
  const backupDir = opts.backups?.dir ?? join(dirname(opts.dbPath), "backups");
  const keepBackups = opts.dbPath === ":memory:" ? 0 : (opts.backups?.keep ?? 7);
  const db = openDatabase(opts.dbPath, (old) => {
    // A failed copy stops the start: changing the schema without one is what this is here to prevent.
    if (keepBackups) console.log(`Backed up the database to ${takeBackup(old, filesDir, backupDir, "upgrade", 3).path} before upgrading it`);
  });
  // Before anything reads a secret: check the key, and encrypt whatever is still readable.
  const cipher = opts.secretKey ? vault(opts.secretKey(!hasSealed(db))) : PLAIN;
  const sealed = sealStored(db, cipher);
  if (sealed) console.log(`Encrypted ${sealed} stored secret value(s). Older copies of the database still hold them readable.`);
  const workflows = new WorkflowRepo(db, cipher);
  const runs = new RunRepo(db);
  const approvals = new ApprovalRepo(db);
  const stats = new StatsRepo(db);
  const cache = new SqliteStepCache(db);
  const secrets = new SecretRepo(db, cipher);
  const triggerState = new TriggerStateRepo(db);
  const memory = new MemoryRepo(db);
  const seen = new SeenRepo(db);
  // An in-memory database (tests) gets a throwaway folder, removed on close.
  const scratchFiles = !opts.filesDir && opts.dbPath === ":memory:" ? mkdtempSync(join(tmpdir(), "stepboard-files-")) : null;
  const files = new FileRepo(db, scratchFiles ?? filesDir);
  const backup = (kind: BackupKind, now = new Date()) => takeBackup(db, filesDir, backupDir, kind, kind === "daily" ? keepBackups : 10, now);
  /** Takes the daily backup when the newest one is a day old (or there is none). */
  const backupIfDue = (now = new Date()): Backup | null => {
    if (!keepBackups) return null;
    const last = listBackups(backupDir).find((b) => b.kind === "daily");
    return last && now.getTime() - last.takenAt.getTime() < 86_400_000 ? null : backup("daily", now);
  };
  const registry = createRegistry();
  // The Composer and Draft fields are dialogs a person is watching: first in the lane.
  // The key saved from the board wins over the environment; clearing it goes back.
  const settings = new SettingsRepo(db, cipher);
  const ai = new SwitchableProvider(opts.ai);
  const lane = new ModelLane(opts.modelSlots ?? 1);
  const applyAi = () => {
    const saved = settings.ai();
    ai.current = saved ? new OpenAICompatibleProvider(saved.baseUrl, saved.model, saved.apiKey) : opts.ai;
    lane.setCapacity(saved ? (saved.slots ?? defaultSlots(saved.baseUrl)) : (opts.modelSlots ?? 1));
  };
  applyAi();
  const composerAi = lanedProvider(ai, lane, () => ({ priority: Number.POSITIVE_INFINITY, interactive: true }));
  const manager = new RunManager({ workflows, runs, approvals, stats, cache, registry, secrets, memory, seen, files, lane, ai, concurrency: opts.concurrency });
  if (opts.examplesDir) seedExamples(workflows, opts.examplesDir);
  const recovered = manager.recover();

  const triggerContext: TriggerContext = {
    state: triggerState,
    start: (workflowId, input, trigger) => {
      try {
        manager.start({ workflowId, input, trigger });
      } catch (err) {
        // A skip is the workflow's own setting, shown on its trigger card; not an error.
        if (!(err instanceof SkippedError)) throw err;
      }
    },
    now: () => new Date(),
    fetch: globalThis.fetch,
  };
  // `ticker` stays the schedule source so tests can drive it minute by minute.
  const ticker = new ScheduleTrigger(triggerContext);
  const folder = new FolderTrigger(triggerContext);
  const page = new PageTrigger(triggerContext);
  const failure = new FailureTrigger(triggerContext, {
    workflow: (id) => workflows.get(id),
    failedStep: (runId) => {
      const failed = runs.events(runId).find((e) => e.type === "step.failed" && !e.data?.cancelled);
      const run = failed && runs.get(runId);
      return (failed && run?.graph.nodes.find((n) => n.id === failed.nodeId)?.name) ?? null;
    },
  });
  manager.subscribe((m) => {
    if (m.kind === "run") failure.runFinished(m.run);
  });
  const sources: TriggerSource[] = [ticker, folder, page, failure];
  const triggers = new TriggerHub(triggerContext, sources, () => workflows.list());
  // With timers off (tests), sources still follow edits; they just never poll on their own.
  if (opts.cron !== false) {
    ticker.start();
    folder.start();
    page.start();
    triggers.start();
  } else triggers.sync();
  // Runs cut off by a crash were marked interrupted before anything could listen; report them now.
  for (const id of recovered.interrupted) {
    const run = runs.get(id);
    if (run) failure.runFinished(run);
  }

  const api = createApi({ spend: () => spend(db), checks: new CheckRepo(db), workflows, runs, approvals, cache, manager, registry, secrets, memory, seen, files, triggers, triggerState, pdfEngine: opts.pdfEngine === undefined ? findEngine() : opts.pdfEngine, ai, composerAi, lane, composerModel: opts.composerModel,
    settings,
      saveAi: (value) => {
      const before = settings.ai();
      settings.setAi(value);
      applyAi();
      // A different service or model means different answers; anything else keeps what was paid for.
      if (before?.baseUrl !== value?.baseUrl || before?.model !== value?.model) cache.clear();
    },
  });

  // A web page can point its own name at 127.0.0.1 and then read from this server as if it were
  // its own (DNS rebinding). Its requests carry that name in Host, so unknown names are refused.
  const hosts = new Set([...LOCAL_HOSTS, ...(opts.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean)]);

  const server: Server = createServer(async (req, res) => {
    try {
      // Secret hook URLs carry their own credential, so pages on any site may call them.
      const secretHook = SECRET_HOOK.test(new URL(req.url ?? "/", "http://localhost").pathname);
      if (secretHook) {
        res.setHeader("access-control-allow-origin", "*");
        if (req.method === "OPTIONS") {
          res.writeHead(204, { "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });
          res.end();
          return;
        }
      }
      if (!secretHook && !hosts.has(hostName(req.headers.host) ?? "")) {
        sendJson(res, 403, { error: "StepBoard doesn't answer to this host name. Add it to STEPBOARD_ALLOWED_HOSTS if it is yours." });
        return;
      }
      // Binding to 127.0.0.1 stops other machines, not other web pages: a site open in your
      // browser could still POST here. Browsers send Origin on such requests, so reject foreign ones.
      if (!secretHook && req.method !== "GET" && req.method !== "HEAD" && !isLocalOrigin(req.headers.origin)) {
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

  // Old runs and cached results are cleared shortly after startup, then hourly.
  const retention = { ...DEFAULT_RETENTION, ...opts.retention };
  let stopping = false;
  let pruning = Promise.resolve();
  const pruneNow = () => (pruning = pruning.then(async () => {
    if (stopping) return;
    await prune(db, retention, () => stopping);
    if (!stopping) files.gc();
  }));
  // The backup comes first, so what pruning removes is still in it.
  const timed = () => void new Promise<void>((done) => {
    try {
      if (!stopping) backupIfDue();
    } catch (err) {
      console.error("Could not back up the database:", err);
    }
    done();
  }).then(pruneNow).catch((err) => console.error("Could not clear old runs:", err));
  const pruneTimers = opts.cron === false ? [] : [setTimeout(timed, 10_000).unref(), setInterval(timed, 3_600_000).unref()];

  /** Stops the triggers, interrupts active runs and closes the database. */
  async function close(): Promise<void> {
    triggers.stop();
    for (const t of pruneTimers) clearTimeout(t);
    stopping = true;
    await pruning.catch(() => {});
    await manager.shutdown();
    // close() waits for open sockets; SSE streams never end on their own, so drop them first.
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections();
    await closed;
    db.close();
    if (scratchFiles) rmSync(scratchFiles, { recursive: true, force: true });
  }

  return { server, manager, workflows, runs, approvals, registry, secrets, triggerState, memory, seen, files, lane, stats, triggers, recovered, ticker, close, prune: pruneNow, cacheSize: () => cacheSize(db), backup, backupIfDue, spend: () => spend(db) };
}
