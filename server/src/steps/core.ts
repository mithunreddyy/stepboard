/**
 * Core step types: trigger, transform, code, condition, delay, output.
 * Each definition receives its config with all `{{ }}` templates already resolved.
 */
import { sleep } from "../engine/executor.ts";
import type { StepDefinition } from "../engine/step-definition.ts";
import type { Json } from "../engine/types.ts";
import { runUserCode } from "../sandbox/code-runner.ts";

/** Entry point. The executor completes it directly with the run input; `run` is never called. */
export const triggerStep: StepDefinition = {
  type: "trigger",
  label: "Trigger",
  category: "Trigger",
  description: "Starts the workflow. Manual runs, webhooks (POST /hooks/<workflow-id>) and cron schedules all enter here; the payload is available as {{ input }}.",
  fields: [
    { key: "kind", label: "Starts on", kind: "select", options: ["manual", "webhook", "schedule"] },
    { key: "cron", label: "Cron schedule (UTC)", kind: "text", help: "5 fields: minute hour day month weekday, e.g. */15 * * * *" },
    { key: "sampleInput", label: "Sample input", kind: "json", help: "Pre-filled when you click Run, and used as the input of scheduled runs." },
  ],
  defaults: () => ({ kind: "manual", cron: "", sampleInput: {} }),
  handles: () => null,
  cacheable: () => false,
  retryable: false,
  baseWeightMs: 0,
  /** Never invoked; the executor seeds the trigger with the run input. */
  async run() {
    return { output: null };
  },
};

/** Builds a new value from templates: the glue step for reshaping data without code. */
export const transformStep: StepDefinition = {
  type: "transform",
  label: "Transform",
  category: "Data",
  description: "Builds a JSON value from templates. Every string may contain {{ }} expressions; a string that is only one expression keeps its type.",
  fields: [{ key: "value", label: "Value", kind: "json", template: true }],
  defaults: () => ({ value: { text: "{{ input.text }}" } }),
  handles: () => null,
  cacheable: () => true,
  retryable: false,
  baseWeightMs: 1,
  /** Returns the resolved value as the output. */
  async run(config) {
    return { output: config.value ?? null };
  },
};

/** Arbitrary JavaScript over named inputs, sandboxed in node:vm with a timeout. */
export const codeStep: StepDefinition = {
  type: "code",
  label: "Code",
  category: "Data",
  description: "Runs a JavaScript function body. Read values from `inputs` (resolved from the Inputs templates) and `return` a JSON value. console.log lines appear in the run log.",
  fields: [
    { key: "inputs", label: "Inputs", kind: "json", template: true },
    { key: "code", label: "JavaScript", kind: "code" },
    { key: "timeoutMs", label: "Timeout (ms)", kind: "number" },
  ],
  rawKeys: ["code"],
  defaults: () => ({ inputs: { data: "{{ input }}" }, code: "// inputs.data holds the trigger payload\nreturn { echoed: inputs.data };", timeoutMs: 5000 }),
  handles: () => null,
  cacheable: () => true,
  retryable: true,
  baseWeightMs: 20,
  /** Executes the snippet and forwards its console output to the step log. */
  async run(config, ctx) {
    const { value, logs } = await runUserCode(String(config.code ?? ""), config.inputs ?? null, Number(config.timeoutMs) || 5000, ctx.signal);
    for (const line of logs) ctx.log(line);
    return { output: value };
  },
};

/** Deterministic two-way branch on a boolean template. */
export const conditionStep: StepDefinition = {
  type: "condition",
  label: "Condition",
  category: "Logic",
  description: "Routes to the `true` or `false` branch. Write the test as one expression, e.g. {{ steps.score.value > 0.7 }}. Steps on the branch not taken are skipped.",
  fields: [{ key: "test", label: "Test", kind: "text", template: true }],
  defaults: () => ({ test: "{{ len(input.items) > 0 }}" }),
  handles: () => ["true", "false"],
  cacheable: () => true,
  retryable: false,
  baseWeightMs: 1,
  /** Picks the branch from the truthiness of the resolved test. */
  async run(config) {
    const pass = !!config.test && config.test !== "false" && config.test !== "0";
    return { output: { result: pass }, handles: [pass ? "true" : "false"] };
  },
};

/** Waits a fixed time. Never cached, since the point is the passage of time. */
export const delayStep: StepDefinition = {
  type: "delay",
  label: "Delay",
  category: "Flow",
  description: "Pauses this branch for the given number of milliseconds (other branches keep running).",
  fields: [{ key: "ms", label: "Milliseconds", kind: "number" }],
  defaults: () => ({ ms: 1000 }),
  handles: () => null,
  cacheable: () => false,
  retryable: false,
  baseWeightMs: 1000,
  /** Sleeps, honouring cancellation. */
  async run(config, ctx) {
    const ms = Math.min(Math.max(0, Number(config.ms) || 0), 110_000);
    await sleep(ms, ctx.signal);
    return { output: { waitedMs: ms } };
  },
};

/** Declares the run's final result (at most one per workflow). */
export const outputStep: StepDefinition = {
  type: "output",
  label: "Output",
  category: "Flow",
  description: "Sets the workflow result. Webhook callers using ?wait=1 and parent `map` steps receive this value.",
  fields: [{ key: "value", label: "Result", kind: "json", template: true }],
  defaults: () => ({ value: { result: "{{ input }}" } }),
  handles: () => null,
  cacheable: () => true,
  retryable: false,
  baseWeightMs: 0,
  /** The result is the resolved template; the run manager stores it as the run output. */
  async run(config) {
    return { output: (config.value ?? null) as Json };
  },
};
