/**
 * Core step types: trigger, transform, code, condition, delay, output.
 * Each definition receives its config with all `{{ }}` templates already resolved.
 */
import { sleep } from "../engine/executor.ts";
import type { StepDefinition } from "../engine/step-definition.ts";
import type { Json } from "../engine/types.ts";
import { runUserCode } from "../sandbox/code-runner.ts";

/** Entry point. The executor completes it directly with the run input; `run` is never called. */
/** How a workflow can start. */
export const TRIGGER_KINDS = ["manual", "webhook", "schedule", "folder", "page", "failure"];

export const triggerStep: StepDefinition = {
  type: "trigger",
  label: "Trigger",
  category: "Trigger",
  description: "Starts the workflow: by hand, from a webhook (POST /hooks/<workflow-id>), on a cron schedule, when a file lands in a folder, when a web page changes, or when another workflow's automatic run fails. The payload is available as {{ input }}.",
  fields: [
    { key: "kind", label: "Starts on", kind: "select", options: TRIGGER_KINDS },
    { key: "tokenLimit", label: "AI token limit per run", kind: "number", help: "Blank for no limit. Counts this run and the runs it starts; no new AI call starts once it is reached." },
    { key: "watch", label: "Watch these workflows", kind: "workflows", help: "Runs when an automatic run (schedule, folder, page or webhook) of one of them fails. The run's details are the input.", when: { kind: ["failure"] } },
    { key: "scheduleType", label: "Repeat", kind: "select", options: ["cron", "interval"], help: "A cron schedule, or every so many minutes, hours, days or weeks.", when: { kind: ["schedule"] } },
    { key: "cron", label: "Cron schedule", kind: "text", help: "5 fields: minute hour day month weekday, e.g. */15 * * * *", when: { kind: ["schedule"], scheduleType: ["cron"] } },
    { key: "everyAmount", label: "Every", kind: "number", help: "1 to 1000, counted from the last run.", when: { kind: ["schedule"], scheduleType: ["interval"] } },
    { key: "everyUnit", label: "Unit", kind: "select", options: ["minutes", "hours", "days", "weeks"], when: { kind: ["schedule"], scheduleType: ["interval"] } },
    {
      key: "timezone",
      label: "Time zone",
      kind: "text",
      help: "Times follow this zone's clock, including daylight saving. A time skipped by the clock change doesn't run; a time that repeats runs once.",
      suggest: "timezones",
      fallback: "UTC",
      when: { kind: ["schedule"] },
    },
    {
      key: "overlap",
      label: "When a run is already going",
      kind: "select",
      options: ["start", "skip"],
      help: "start: run anyway. skip: don't start a new run while one is queued, running or waiting. Runs you start by hand always start.",
      fallback: "start",
      when: { kind: ["schedule", "folder", "page", "webhook", "failure"] },
    },
    { key: "catchUp", label: "Run once after missed times", kind: "boolean", help: "If the server was off when this was due, run once for the latest missed time when it starts.", when: { kind: ["schedule"] } },
    { key: "path", label: "Folder", kind: "text", help: "Absolute path or ~/ for your home folder. Files already there when you save are skipped.", when: { kind: ["folder"] } },
    { key: "pattern", label: "File name pattern", kind: "text", help: "* matches any characters, ? one character, e.g. *.jpg", when: { kind: ["folder"] } },
    { key: "url", label: "Page URL", kind: "text", help: "Checked on a timer; a run starts when the page differs from the last check.", when: { kind: ["page"] } },
    { key: "everyMinutes", label: "Check every (minutes)", kind: "number", help: "At least 5.", when: { kind: ["page"] } },
    { key: "textOnly", label: "Compare text only", kind: "boolean", help: "Ignore markup, scripts and styles, so only visible text changes count.", when: { kind: ["page"] } },
    { key: "sampleInput", label: "Sample input", kind: "json", help: "Pre-filled when you click Run, and used as the input of scheduled runs." },
  ],
  // New schedules follow the server's own clock; saved triggers without a zone keep UTC.
  defaults: () => ({ kind: "manual", scheduleType: "cron", cron: "", everyAmount: 1, everyUnit: "hours", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, catchUp: false, overlap: "start", path: "", pattern: "*", url: "", everyMinutes: 30, textOnly: true, watch: [], sampleInput: {} }),
  validate: (node) => {
    const kinds = TRIGGER_KINDS;
    const kind = node.config.kind;
    return kind === undefined || kind === "" || kinds.includes(String(kind)) ? [] : [{ level: "error", nodeId: node.id, message: `Trigger kind '${String(kind)}' is not one of ${kinds.join(", ")}` }];
  },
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
  // An object literal outputs exactly its keys; anything else is only known at run time.
  outputFields: (node) => (node.config.value && typeof node.config.value === "object" && !Array.isArray(node.config.value) ? Object.keys(node.config.value) : null),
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
  outputFields: () => ["result"],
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
  outputFields: () => ["waitedMs"],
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
