/**
 * The model lane: every model request across all runs waits here for one of a few slots (a local
 * model server usually answers one request at a time). Waiting requests are served by urgency:
 * interactive ones (a person is watching) first, then higher priority (remaining work in ms), then
 * arrival. A request waiting longer than `promoteAfterMs` counts as interactive, so automatic work
 * is never starved. Pure: no I/O, injected like the cache and the AI provider.
 */

export interface LaneRequest {
  priority: number;
  interactive: boolean;
  signal?: AbortSignal;
}

export interface LaneGrant {
  /** Frees the slot; safe to call more than once. */
  release(): void;
  /** How long the request waited for its slot. */
  waitedMs: number;
  /** Requests that were ahead of it when it joined the queue. */
  ahead: number;
}

type Waiter = { req: LaneRequest; seq: number; since: number; ahead: number; grant: (g: LaneGrant) => void; fail: (err: unknown) => void; onAbort?: () => void };

export class ModelLane {
  private capacity: number;
  private promoteAfterMs: number;
  private now: () => number;
  private queue: Waiter[] = [];
  private used = 0;
  private seq = 0;

  constructor(capacity = 1, opts: { promoteAfterMs?: number; now?: () => number } = {}) {
    this.capacity = Math.max(1, Math.floor(capacity) || 1);
    this.promoteAfterMs = opts.promoteAfterMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  get waiting(): number {
    return this.queue.length;
  }

  get inUse(): number {
    return this.used;
  }

  /** Resolves when the request gets a slot; rejects (and leaves the queue) if its signal aborts. */
  acquire(req: LaneRequest): Promise<LaneGrant> {
    if (req.signal?.aborted) return Promise.reject(req.signal.reason);
    return new Promise<LaneGrant>((grant, fail) => {
      const w: Waiter = { req, seq: this.seq++, since: this.now(), ahead: 0, grant, fail };
      w.ahead = this.queue.filter((o) => this.before(o, w)).length;
      if (req.signal) {
        w.onAbort = () => {
          const i = this.queue.indexOf(w);
          if (i < 0) return;
          this.queue.splice(i, 1);
          fail(req.signal!.reason);
        };
        req.signal.addEventListener("abort", w.onAbort, { once: true });
      }
      this.queue.push(w);
      this.dispatch();
    });
  }

  /** True when `a` should be served before `b`. */
  private before(a: Waiter, b: Waiter): boolean {
    const now = this.now();
    const ia = a.req.interactive || now - a.since >= this.promoteAfterMs;
    const ib = b.req.interactive || now - b.since >= this.promoteAfterMs;
    if (ia !== ib) return ia;
    if (a.req.priority !== b.req.priority) return a.req.priority > b.req.priority;
    return a.seq < b.seq;
  }

  /** Hands free slots to the most urgent waiters. */
  private dispatch(): void {
    while (this.used < this.capacity && this.queue.length) {
      let best = 0;
      for (let i = 1; i < this.queue.length; i++) if (this.before(this.queue[i]!, this.queue[best]!)) best = i;
      const w = this.queue.splice(best, 1)[0]!;
      if (w.onAbort) w.req.signal!.removeEventListener("abort", w.onAbort);
      this.used++;
      let released = false;
      w.grant({
        waitedMs: this.now() - w.since,
        ahead: w.ahead,
        release: () => {
          if (released) return;
          released = true;
          this.used--;
          this.dispatch();
        },
      });
    }
  }
}
