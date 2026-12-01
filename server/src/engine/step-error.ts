/** How a failed step should be treated: try again, or stop and tell the person what to fix. */
export class StepError extends Error {
  /** The same request may well succeed shortly (busy, server error, network). */
  transient: boolean;
  /** Trying again cannot help (rejected key, unknown model). */
  permanent: boolean;
  status?: number;
  retryAfterMs?: number;

  constructor(message: string, opts: { status?: number; transient?: boolean; permanent?: boolean; retryAfterMs?: number } = {}) {
    super(message);
    this.status = opts.status;
    this.transient = opts.transient ?? false;
    this.permanent = opts.permanent ?? false;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

/** Statuses worth another try. */
export const isTransientStatus = (status: number) => status === 408 || status === 429 || (status >= 500 && status !== 501);

/** `Retry-After` in milliseconds (seconds or an HTTP date), capped so a run never stalls for long. */
export function retryAfterMs(headers: Headers): number | undefined {
  const v = headers.get("retry-after");
  if (!v) return undefined;
  const ms = /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v) - Date.now();
  return Number.isFinite(ms) ? Math.min(30_000, Math.max(0, ms)) : undefined;
}
