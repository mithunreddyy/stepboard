/**
 * Page-changed trigger: fetches a URL on a timer and starts a run when the content differs from
 * the last good check. The first check, and any change of URL or mode, only records a baseline.
 */
import { createHash } from "node:crypto";
import type { JsonObject, Workflow } from "../engine/types.ts";
import { htmlToText, lineDiff } from "./diff.ts";
import { triggerConfig, type TriggerContext, type TriggerSource, type TriggerStatus } from "./hub.ts";

/** Stored per workflow; `body` is what the next change is compared against. */
interface PageState {
  url?: string;
  textOnly?: boolean;
  hash?: string;
  body?: string;
  lastCheckedAt?: string;
  lastFiredAt?: string;
  lastError?: string | null;
}

const MIN_MINUTES = 5;
const DEFAULT_MINUTES = 30;
/** Characters kept from a page; enough for a list or an article, not a whole web app. */
const MAX_BODY = 200_000;
const TIMEOUT_MS = 20_000;

export class PageTrigger implements TriggerSource {
  readonly kind = "page";
  private ctx: TriggerContext;
  private workflows: Workflow[] = [];
  private timers = new Map<string, { timer: ReturnType<typeof setInterval>; every: number; url: string }>();
  private running = false;

  constructor(ctx: TriggerContext) {
    this.ctx = ctx;
  }

  /** Starts per-workflow timers; until then (tests) checks only happen when called. */
  start(): void {
    this.running = true;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    for (const t of this.timers.values()) clearInterval(t.timer);
    this.timers.clear();
  }

  sync(workflows: Workflow[]): void {
    const keep = new Set(workflows.map((w) => w.id));
    for (const w of this.workflows) if (!keep.has(w.id)) this.ctx.state.delete(w.id, this.kind);
    this.workflows = workflows;
    for (const [id, t] of this.timers) {
      if (keep.has(id)) continue;
      clearInterval(t.timer);
      this.timers.delete(id);
    }
    if (this.running) this.schedule();
  }

  intervalFor(w: Workflow): number {
    const n = Number(triggerConfig(w)?.everyMinutes);
    return Math.max(MIN_MINUTES, Number.isFinite(n) && n > 0 ? n : DEFAULT_MINUTES) * 60_000;
  }

  /** One check of one workflow's page. Never throws; problems land in `lastError`. */
  async check(workflowId: string): Promise<void> {
    const w = this.workflows.find((x) => x.id === workflowId);
    if (!w) return;
    const config = triggerConfig(w)!;
    const url = typeof config.url === "string" ? config.url.trim() : "";
    const textOnly = config.textOnly !== false;
    const state = (this.ctx.state.get(w.id, this.kind) ?? {}) as PageState;
    const checkedAt = this.ctx.now().toISOString();
    const save = (next: PageState) => this.ctx.state.set(w.id, this.kind, next as JsonObject);

    if (!/^https?:\/\//i.test(url)) return save({ ...state, lastCheckedAt: checkedAt, lastError: "Enter a page URL starting with http:// or https://" });
    let body: string;
    try {
      const res = await this.ctx.fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "text/html, text/plain, */*" } });
      if (!res.ok) return this.unchanged(w) ? save({ ...state, lastCheckedAt: checkedAt, lastError: `HTTP ${res.status}` }) : undefined;
      body = (await res.text()).slice(0, MAX_BODY);
    } catch (err) {
      if (!this.unchanged(w)) return;
      return save({ ...state, lastCheckedAt: checkedAt, lastError: `Can't reach the page: ${(err as Error).message}` });
    }
    if (!this.unchanged(w)) return;

    const current = textOnly ? htmlToText(body) : body;
    const hash = createHash("sha256").update(current).digest("hex");
    if (!state.hash || state.url !== url || state.textOnly !== textOnly) {
      return save({ url, textOnly, hash, body: current, lastCheckedAt: checkedAt, lastFiredAt: state.lastFiredAt, lastError: null });
    }
    if (hash === state.hash) return save({ ...state, lastCheckedAt: checkedAt, lastError: null });

    const previous = state.body ?? "";
    save({ url, textOnly, hash, body: current, lastCheckedAt: checkedAt, lastFiredAt: checkedAt, lastError: null });
    try {
      this.ctx.start(w.id, { url, checkedAt, previous, current, ...lineDiff(previous, current) }, this.kind);
    } catch (err) {
      console.error(`Page run of ${w.id} failed to start:`, err);
    }
  }

  status(workflowId: string): TriggerStatus | null {
    const w = this.workflows.find((x) => x.id === workflowId);
    if (!w) return null;
    const s = (this.ctx.state.get(workflowId, this.kind) ?? {}) as PageState;
    return { kind: this.kind, lastCheckedAt: s.lastCheckedAt ?? null, lastFiredAt: s.lastFiredAt ?? null, lastError: s.lastError ?? null, detail: { everyMinutes: this.intervalFor(w) / 60_000 } };
  }

  /** False when a sync during the fetch removed the workflow or changed its trigger. */
  private unchanged(w: Workflow): boolean {
    const now = this.workflows.find((x) => x.id === w.id);
    return !!now && JSON.stringify(triggerConfig(now)) === JSON.stringify(triggerConfig(w));
  }

  /** (Re)creates timers whose URL or interval changed; a new timer checks right away. */
  private schedule(): void {
    for (const w of this.workflows) {
      const every = this.intervalFor(w);
      const url = String(triggerConfig(w)?.url ?? "");
      const cur = this.timers.get(w.id);
      if (cur && cur.every === every && cur.url === url) continue;
      if (cur) clearInterval(cur.timer);
      const timer = setInterval(() => void this.check(w.id), every);
      timer.unref();
      this.timers.set(w.id, { timer, every, url });
      void this.check(w.id);
    }
  }
}
