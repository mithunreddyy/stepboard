/**
 * Folder trigger: starts a run for each new or changed file in a folder. Polls with readdir and
 * stat rather than fs.watch, whose events differ between macOS, Linux and Windows.
 */
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JsonObject, Workflow } from "../engine/types.ts";
import { triggerConfig, type TriggerContext, type TriggerSource, type TriggerStatus } from "./hub.ts";

/** What the folder looked like at the last poll, persisted so restarts don't refire. */
interface FolderState {
  path?: string;
  pattern?: string;
  seen?: Record<string, { size: number; mtimeMs: number }>;
  /** Size of a new or changed file at the previous poll; it fires once the size holds. */
  pending?: Record<string, number>;
  lastCheckedAt?: string;
  lastFiredAt?: string;
  lastError?: string | null;
}

/** Expands a leading `~/` to the home folder. */
export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** `*` and `?` on the file name, case-insensitive like the macOS and Windows file systems. */
export function globToRegExp(pattern: string): RegExp {
  const body = (pattern.trim() || "*")
    .split("")
    .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`, "i");
}

export class FolderTrigger implements TriggerSource {
  readonly kind = "folder";
  private ctx: TriggerContext;
  private intervalMs: number;
  private workflows: Workflow[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;

  constructor(ctx: TriggerContext, opts: { intervalMs?: number } = {}) {
    this.ctx = ctx;
    this.intervalMs = opts.intervalMs ?? 5000;
  }

  start(): void {
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  sync(workflows: Workflow[]): void {
    // A workflow that stops watching forgets the folder, so watching again starts from a baseline
    // instead of firing for everything that arrived in between.
    const keep = new Set(workflows.map((w) => w.id));
    for (const w of this.workflows) if (!keep.has(w.id)) this.ctx.state.delete(w.id, this.kind);
    this.workflows = workflows;
  }

  /** One pass over every watched folder; overlapping calls are skipped. Never throws. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const w of this.workflows) await this.pollOne(w);
    } finally {
      this.polling = false;
    }
  }

  status(workflowId: string): TriggerStatus | null {
    if (!this.workflows.some((w) => w.id === workflowId)) return null;
    const s = (this.ctx.state.get(workflowId, this.kind) ?? {}) as FolderState;
    return { kind: this.kind, lastCheckedAt: s.lastCheckedAt ?? null, lastFiredAt: s.lastFiredAt ?? null, lastError: s.lastError ?? null, detail: { files: Object.keys(s.seen ?? {}).length } };
  }

  private async pollOne(w: Workflow): Promise<void> {
    const config = triggerConfig(w)!;
    const rawPath = typeof config.path === "string" ? config.path.trim() : "";
    const pattern = typeof config.pattern === "string" && config.pattern.trim() ? config.pattern.trim() : "*";
    const state = (this.ctx.state.get(w.id, this.kind) ?? {}) as FolderState;
    const now = this.ctx.now().toISOString();
    const save = (next: FolderState) => this.ctx.state.set(w.id, this.kind, next as JsonObject);

    if (!rawPath) return save({ ...state, lastCheckedAt: now, lastError: "Choose a folder to watch" });
    const path = expandHome(rawPath);
    let files: { name: string; size: number; mtimeMs: number }[];
    try {
      files = await this.list(path, globToRegExp(pattern));
      if (!this.unchanged(w)) return;
    } catch (err) {
      if (!this.unchanged(w)) return;
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR";
      return save({ ...state, lastCheckedAt: now, lastError: missing ? `Folder not found: ${rawPath}` : `Can't read ${rawPath}: ${(err as Error).message}` });
    }

    // A new folder or pattern starts from what is there now; only later arrivals start runs.
    if (state.path !== path || state.pattern !== pattern) {
      return save({ path, pattern, seen: Object.fromEntries(files.map((f) => [f.name, { size: f.size, mtimeMs: f.mtimeMs }])), pending: {}, lastCheckedAt: now, lastFiredAt: state.lastFiredAt, lastError: null });
    }

    const seen: NonNullable<FolderState["seen"]> = {};
    const pending: NonNullable<FolderState["pending"]> = {};
    let lastFiredAt = state.lastFiredAt;
    for (const f of files) {
      const before = state.seen?.[f.name];
      if (before && before.size === f.size && before.mtimeMs === f.mtimeMs) {
        seen[f.name] = before;
        continue;
      }
      if (state.pending?.[f.name] !== f.size) {
        pending[f.name] = f.size;
        if (before) seen[f.name] = before;
        continue;
      }
      seen[f.name] = { size: f.size, mtimeMs: f.mtimeMs };
      lastFiredAt = now;
      try {
        this.ctx.start(w.id, { path: join(path, f.name), name: f.name, size: f.size, modifiedAt: new Date(f.mtimeMs).toISOString() }, this.kind);
      } catch (err) {
        console.error(`Folder run of ${w.id} failed to start:`, err);
      }
    }
    save({ path, pattern, seen, pending, lastCheckedAt: now, lastFiredAt, lastError: null });
  }

  /**
   * False when a sync during the await removed the workflow or changed its trigger. Saving then
   * would bring back state that sync deleted, and a later re-enable would fire for every file.
   */
  private unchanged(w: Workflow): boolean {
    const now = this.workflows.find((x) => x.id === w.id);
    return !!now && JSON.stringify(triggerConfig(now)) === JSON.stringify(triggerConfig(w));
  }

  /** Regular files in `path` whose names match; subfolders are not walked. */
  private async list(path: string, match: RegExp) {
    const entries = await readdir(path, { withFileTypes: true });
    const out: { name: string; size: number; mtimeMs: number }[] = [];
    for (const e of entries) {
      if (!e.isFile() || !match.test(e.name)) continue;
      try {
        const s = await stat(join(path, e.name));
        out.push({ name: e.name, size: s.size, mtimeMs: s.mtimeMs });
      } catch {
        /* removed between readdir and stat */
      }
    }
    return out;
  }
}
