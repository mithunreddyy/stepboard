/**
 * Runs user JavaScript for the Code step on a pool of worker threads, so a slow or stuck snippet
 * never stalls the server and several run side by side.
 *
 * SECURITY NOTE: neither `node:vm` nor a worker thread is a security boundary. They stop accidents
 * (no `require`, no `process`, no host objects, hard time and memory limits) but a determined
 * author can escape. StepBoard therefore binds to 127.0.0.1 and treats workflow authors as trusted.
 *
 * Hardening that is applied:
 *  - inputs cross the boundary as a JSON *string* and are parsed inside the sandbox, so no
 *    host-realm objects (whose constructors lead back to the host `Function`) are exposed;
 *  - `console.log` is implemented inside the sandbox realm and read back afterwards;
 *  - `codeGeneration: { strings: false }` disables eval/new Function inside the context;
 *  - sync code is bounded by the vm `timeout`; everything else by ending the worker, which also
 *    stops loops that start after an `await`;
 *  - the result is round-tripped through JSON, so only plain data leaves.
 */
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { Json } from "../engine/types.ts";

/** Result of running a snippet. */
export interface CodeResult {
  value: Json;
  logs: string[];
}

/** Heap limit per worker: a runaway allocation ends that step, not the server. */
const MEMORY_MB = 256;
/** Extra time before ending a worker, so the vm's own timeout can finish it and keep the worker. */
const GRACE_MS = 50;
/** How long a worker may take to drain after answering before it is replaced. */
const DRAIN_MS = 1000;
export const POOL_SIZE = Math.max(1, availableParallelism() - 1);

interface Job {
  message: { code: string; inputs: string; timeoutMs: number };
  resolve: (r: CodeResult) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Slot {
  worker: Worker;
  ready: boolean;
  job?: Job;
  drain?: ReturnType<typeof setTimeout>;
}

const slots: Slot[] = [];
const queue: Job[] = [];

/** Settles a job once and releases what it holds. */
function finish(job: Job, outcome: { value: CodeResult } | { error: unknown }): void {
  clearTimeout(job.timer);
  if (job.onAbort) job.signal!.removeEventListener("abort", job.onAbort);
  if ("value" in outcome) job.resolve(outcome.value);
  else job.reject(outcome.error);
}

/** Removes a worker, failing whatever it was running. */
function drop(slot: Slot, error?: unknown): void {
  const at = slots.indexOf(slot);
  if (at < 0) return;
  slots.splice(at, 1);
  clearTimeout(slot.drain);
  // A worker that dies before it was ever ready would respawn forever; fail a waiting job instead.
  const job = slot.job ?? (!slot.ready && error ? queue.shift() : undefined);
  slot.job = undefined;
  if (job) finish(job, { error: error ?? new Error("The code step stopped unexpectedly") });
  void slot.worker.terminate();
  pump();
}

function spawn(): void {
  const worker = new Worker(new URL("./code-worker.ts", import.meta.url), { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB } });
  const slot: Slot = { worker, ready: false };
  slots.push(slot);
  worker.on("message", (m: { ready?: true; ok?: boolean; text?: string; logs?: string; error?: string }) => {
    if (m.ready) {
      clearTimeout(slot.drain);
      slot.drain = undefined;
      slot.ready = true;
      worker.unref();
      return pump();
    }
    const job = slot.job;
    if (!job) return;
    slot.job = undefined;
    slot.drain = setTimeout(() => drop(slot), DRAIN_MS).unref();
    if (!m.ok) return finish(job, { error: new Error(m.error) });
    try {
      finish(job, { value: { value: JSON.parse(m.text!) as Json, logs: JSON.parse(m.logs!) as string[] } });
    } catch (err) {
      finish(job, { error: err });
    }
  });
  worker.on("error", (err: Error & { code?: string }) => drop(slot, err.code === "ERR_WORKER_OUT_OF_MEMORY" ? new Error(`Code ran out of memory (limit ${MEMORY_MB} MB)`) : err));
  worker.on("exit", () => drop(slot));
}

/** Gives queued jobs to ready workers, starting more while there is room. */
function pump(): void {
  for (const slot of slots) {
    if (!queue.length) return;
    if (!slot.ready || slot.job) continue;
    const job = queue.shift()!;
    slot.job = job;
    slot.ready = false;
    slot.worker.ref();
    // The clock starts when a worker takes the job, not while it waits for one.
    const { timeoutMs } = job.message;
    job.timer = setTimeout(() => drop(slot, new Error(`Code timed out after ${timeoutMs} ms`)), timeoutMs + GRACE_MS);
    slot.worker.postMessage(job.message);
  }
  let starting = slots.filter((s) => !s.ready && !s.job && !s.drain).length;
  while (queue.length > starting && slots.length < POOL_SIZE) {
    spawn();
    starting++;
  }
}

/**
 * Executes `code` as the body of `async (inputs) => { ... }`. The snippet should `return` a
 * JSON-serialisable value. Throws on errors, timeouts or non-serialisable results.
 */
export function runUserCode(code: string, inputs: Json, timeoutMs = 5000, signal?: AbortSignal): Promise<CodeResult> {
  return new Promise<CodeResult>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const job: Job = { message: { code, inputs: JSON.stringify(inputs ?? null), timeoutMs }, resolve, reject, signal };
    if (signal) {
      job.onAbort = () => {
        const error = signal.reason ?? new Error("Aborted");
        const waiting = queue.indexOf(job);
        if (waiting >= 0) {
          queue.splice(waiting, 1);
          return finish(job, { error });
        }
        const slot = slots.find((s) => s.job === job);
        if (slot) drop(slot, error);
      };
      signal.addEventListener("abort", job.onAbort, { once: true });
    }
    queue.push(job);
    pump();
  });
}
