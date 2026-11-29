/**
 * Runs user JavaScript for the Code step inside a fresh `node:vm` context.
 *
 * SECURITY NOTE: `node:vm` is NOT a security boundary. It stops accidents (no `require`, no
 * `process`, no host objects, timeouts on sync loops and async work) but a determined author
 * can escape it. StepBoard therefore binds to 127.0.0.1 and treats workflow authors as trusted.
 *
 * Hardening that is applied:
 *  - inputs cross the boundary as a JSON *string* and are parsed inside the sandbox, so no
 *    host-realm objects (whose constructors lead back to the host `Function`) are exposed;
 *  - `console.log` is implemented inside the sandbox realm and read back afterwards;
 *  - `codeGeneration: { strings: false }` disables eval/new Function inside the context;
 *  - sync code is bounded by the vm `timeout`, async code by a host-side deadline;
 *  - the result is round-tripped through JSON, so only plain data leaves.
 */
import vm from "node:vm";
import type { Json } from "../engine/types.ts";

/** Result of running a snippet. */
export interface CodeResult {
  value: Json;
  logs: string[];
}

/** Bootstrap evaluated inside the context: defines console and the runner without host objects. */
const BOOTSTRAP = `
  "use strict";
  globalThis.__logs = [];
  globalThis.console = { log: (...a) => { __logs.push(a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")); } };
  globalThis.console.info = globalThis.console.warn = globalThis.console.error = globalThis.console.log;
`;

/**
 * Executes `code` as the body of `async (inputs) => { ... }`. The snippet should `return` a
 * JSON-serialisable value. Throws on errors, timeouts or non-serialisable results.
 */
export async function runUserCode(code: string, inputs: Json, timeoutMs = 5000, signal?: AbortSignal): Promise<CodeResult> {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false }, name: "stepboard-code" });
  vm.runInContext(BOOTSTRAP, context, { timeout: 1000 });
  const wrapped = `(async () => { const inputs = JSON.parse(${JSON.stringify(JSON.stringify(inputs ?? null))});\n${code}\n})()
    .then(v => JSON.stringify(v === undefined ? null : v))`;
  const script = new vm.Script(wrapped, { filename: "code-step.js" });
  const pending = script.runInContext(context, { timeout: timeoutMs }) as Promise<string>;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Code timed out after ${timeoutMs} ms`)), timeoutMs);
    signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("Aborted")), { once: true });
  });
  try {
    const text = await Promise.race([pending, deadline]);
    const logs = JSON.parse(vm.runInContext("JSON.stringify(__logs)", context, { timeout: 500 }) as string) as string[];
    return { value: JSON.parse(text) as Json, logs };
  } catch (err) {
    // Errors thrown in the sandbox come from a different realm, so normalise them.
    const message = err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err);
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}
