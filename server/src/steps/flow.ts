/**
 * Flow-shaping steps: dynamic fan-out (`map`) and human-in-the-loop (`approval`).
 */
import { toText } from "../engine/expression.ts";
import type { StepDefinition } from "../engine/step-definition.ts";
import type { Json } from "../engine/types.ts";

/**
 * Runs `fn` over `items` with at most `limit` promises in flight, preserving result order.
 * A tiny worker-pool: each worker repeatedly claims the next unclaimed index.
 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  /** Claims the next index until none are left; the single JS thread makes `next++` race-free. */
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

/**
 * Dynamic fan-out: the graph grows at run time. For each item a child run of another workflow
 * starts (its trigger receives `{ item, index }`), and the outputs are collected in order.
 */
export const mapStep: StepDefinition = {
  type: "map",
  label: "Map (fan-out)",
  category: "Flow",
  description: "Runs another workflow once per item of a list (in parallel, up to the concurrency limit) and returns the list of their outputs. Child runs appear in run history.",
  fields: [
    { key: "items", label: "Items", kind: "text", template: true, help: "An expression that yields a list, e.g. {{ steps.fetch.body.items }}" },
    { key: "workflowId", label: "Workflow to run per item", kind: "workflow" },
    { key: "concurrency", label: "Parallel children", kind: "number" },
    { key: "maxItems", label: "Max items", kind: "number" },
    { key: "wait", label: "Wait for the runs", kind: "boolean", help: "Off: start the runs and continue at once; their results are not collected.", fallback: true },
  ],
  defaults: () => ({ items: "{{ input.items }}", workflowId: "", concurrency: 3, maxItems: 50, wait: true }),
  outputFields: () => ["count", "results", "started"],
  validate: (node) => (toText(node.config.workflowId) ? [] : [{ level: "error", nodeId: node.id, message: "Map: choose a workflow to run per item" }]),
  handles: () => null,
  cacheable: () => false,
  retryable: false,
  baseWeightMs: 3000,
  /** Starts one child run per item and gathers their outputs. */
  async run(config, ctx) {
    if (!Array.isArray(config.items)) throw new Error("Items must resolve to a list");
    const workflowId = toText(config.workflowId);
    if (!workflowId) throw new Error("Choose a workflow to run per item");
    const max = Math.max(1, Number(config.maxItems) || 50);
    const items = config.items.slice(0, max);
    if (config.items.length > max) ctx.log(`Only the first ${max} of ${config.items.length} items are processed`);
    if (config.wait === false) {
      const started = items.map((item, index) => ({ runId: ctx.startChild(workflowId, { item, index } as Json), item }));
      ctx.log(`Started ${started.length} runs without waiting`);
      return { output: { started, count: started.length } as Json };
    }
    const results = await mapLimit(items, Number(config.concurrency) || 3, (item, index) => ctx.runChild(workflowId, { item, index } as Json));
    return { output: { count: results.length, results } };
  },
};

/** Pauses its branch until a person approves or rejects in the board (or via the API). */
export const approvalStep: StepDefinition = {
  type: "approval",
  label: "Approval",
  category: "Human",
  description: "Pauses this branch until someone approves or rejects it in the Approvals inbox. Other branches keep running, and the wait survives server restarts.",
  fields: [
    { key: "message", label: "Message to the reviewer", kind: "textarea", template: true },
    { key: "details", label: "Details shown to the reviewer", kind: "json", template: true },
  ],
  defaults: () => ({ message: "Approve this?", details: { input: "{{ input }}" } }),
  outputFields: () => ["decision", "comment", "decidedAt"],
  handles: () => ["approve", "reject"],
  cacheable: () => false,
  retryable: false,
  baseWeightMs: 5000,
  /** Waits for the human decision and routes on it. */
  async run(config, ctx) {
    const d = await ctx.waitForApproval(toText(config.message) || "Approve?", config.details ?? null);
    return { output: { decision: d.decision, comment: d.comment, decidedAt: new Date().toISOString() }, handles: [d.decision] };
  },
};
