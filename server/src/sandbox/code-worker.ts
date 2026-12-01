/**
 * One code-step worker: runs each job in a fresh `node:vm` context, off the server's thread.
 * It reports "ready" only once its queue has drained, so work a snippet leaves behind can't
 * delay the next one; the pool replaces a worker that never gets there.
 */
import { parentPort } from "node:worker_threads";
import vm from "node:vm";

/** Bootstrap evaluated inside the context: defines console and the runner without host objects. */
const BOOTSTRAP = `
  "use strict";
  globalThis.__logs = [];
  globalThis.console = { log: (...a) => { __logs.push(a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")); } };
  globalThis.console.info = globalThis.console.warn = globalThis.console.error = globalThis.console.log;
`;

/** Errors thrown in the sandbox come from a different realm, so only their message travels. */
const messageOf = (err: unknown) => (err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));

const port = parentPort!;
const ready = () => setImmediate(() => port.postMessage({ ready: true }));

// A snippet's stray rejection is its own problem, not a reason to lose the worker.
process.on("unhandledRejection", () => {});

port.on("message", async ({ code, inputs, timeoutMs }: { code: string; inputs: string; timeoutMs: number }) => {
  try {
    const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false }, name: "stepboard-code" });
    vm.runInContext(BOOTSTRAP, context, { timeout: 1000 });
    const wrapped = `(async () => { const inputs = JSON.parse(${JSON.stringify(inputs)});\n${code}\n})()
      .then(v => JSON.stringify(v === undefined ? null : v))`;
    const script = new vm.Script(wrapped, { filename: "code-step.js" });
    const text = (await script.runInContext(context, { timeout: timeoutMs })) as string;
    const logs = vm.runInContext("JSON.stringify(__logs)", context, { timeout: 500 }) as string;
    port.postMessage({ ok: true, text, logs });
  } catch (err) {
    port.postMessage({ ok: false, error: messageOf(err) });
  }
  ready();
});

ready();
