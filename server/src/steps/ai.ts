/**
 * AI steps backed by local open-source models (see ai/provider.ts).
 *
 * Caching is opt-in (`config.cache`) because model output is non-deterministic unless the
 * temperature is 0; with caching on, re-running an unchanged prompt costs nothing.
 */
import { extractJson } from "../ai/provider.ts";
import { checkSchema, SUPPORTED_KEYWORDS, validateShape } from "../ai/schema.ts";
import type { StepDefinition } from "../engine/step-definition.ts";
import { toText } from "../engine/expression.ts";
import type { Issue, Json, JsonObject, StepNode } from "../engine/types.ts";

/** True when the node opted into memoisation. */
function optedIn(node: StepNode): boolean {
  return node.config.cache === true;
}

/** Model calls allowed for one answer when a schema is set: the first plus two re-asks. */
const SHAPE_TRIES = 3;
/** Problems quoted back to the model and in the error. */
const SHOWN_PROBLEMS = 5;

/** The schema to check answers against, or null when there is none to apply. */
function schemaOf(config: JsonObject): JsonObject | null {
  const s = config.schema;
  return config.json === true && s && typeof s === "object" && !Array.isArray(s) && Object.keys(s).length ? (s as JsonObject) : null;
}

/** Up to five problems, with a count of the rest. */
function listProblems(problems: string[]): string {
  const shown = problems.slice(0, SHOWN_PROBLEMS).join("; ");
  return problems.length > SHOWN_PROBLEMS ? `${shown} (and ${problems.length - SHOWN_PROBLEMS} more)` : shown;
}

/** Board checks for the schema field; only applies while JSON output is on. */
function checkLlm(node: StepNode): Issue[] {
  const s = node.config.schema;
  if (node.config.json !== true || s === null || s === undefined || s === "") return [];
  const { errors, ignored } = checkSchema(s);
  return [
    ...errors.map((m) => ({ level: "error" as const, nodeId: node.id, message: `Schema: ${m}` })),
    ...(ignored.length ? [{ level: "warning" as const, nodeId: node.id, message: `Schema ignores: ${ignored.join(", ")}` }] : []),
  ];
}

/** A prompt → text or JSON step. */
export const llmStep: StepDefinition = {
  type: "llm",
  label: "AI Prompt",
  category: "AI",
  description: "Sends a prompt to a local model (Ollama by default). With JSON output on, the answer is parsed into structured data you can reference downstream.",
  fields: [
    { key: "prompt", label: "Prompt", kind: "textarea", template: true },
    { key: "system", label: "System instructions", kind: "textarea", template: true },
    { key: "json", label: "JSON output", kind: "boolean" },
    {
      key: "schema",
      label: "Expected shape (JSON Schema)",
      kind: "json",
      help: `Optional. An answer that doesn't fit is asked again twice, then the step fails. Checked: ${SUPPORTED_KEYWORDS.join(", ")}.`,
      when: { json: ["true"] },
    },
    { key: "model", label: "Model (blank = the run's model)", kind: "text" },
    { key: "temperature", label: "Temperature", kind: "number" },
    { key: "cache", label: "Cache identical prompts", kind: "boolean" },
  ],
  defaults: () => ({ prompt: "Summarise in one sentence:\n{{ input.text }}", system: "", json: false, schema: null, model: "", temperature: 0.2, cache: false }),
  handles: () => null,
  cacheable: optedIn,
  usesModel: true,
  retryable: true,
  baseWeightMs: 2500,
  validate: checkLlm,
  /** Calls the model; parses JSON when requested and, with a schema, re-asks until it fits. */
  async run(config, ctx) {
    const schema = schemaOf(config);
    const prompt = toText(config.prompt);
    const request = (text: string) =>
      ctx.ai.chat({
        prompt: text,
        system: toText(config.system) || undefined,
        model: toText(config.model) || undefined,
        json: config.json === true,
        ...(schema ? { schema } : {}),
        temperature: config.temperature === null || config.temperature === undefined ? undefined : Number(config.temperature),
        signal: ctx.signal,
      });
    if (!schema) {
      const res = await request(prompt);
      ctx.log(`${res.model} answered in ${res.ms} ms`);
      const data = config.json === true ? (extractJson(res.text) as Json) : res.text.trim();
      return { output: { text: res.text.trim(), data, model: res.model } };
    }
    let problems: string[] = [];
    for (let attempt = 1; attempt <= SHAPE_TRIES; attempt++) {
      const text = attempt === 1 ? prompt : `${prompt}\n\nYour previous answer did not fit the required shape:\n${problems.slice(0, SHOWN_PROBLEMS).map((p) => `- ${p}`).join("\n")}\nAnswer again with JSON that fits.`;
      const res = await request(text);
      ctx.log(`${res.model} answered in ${res.ms} ms`);
      let data: Json;
      try {
        data = extractJson(res.text) as Json;
        problems = validateShape(data, schema);
      } catch {
        data = null;
        problems = ["$: expected JSON, got text"];
      }
      if (!problems.length) return { output: { text: res.text.trim(), data, model: res.model } };
      ctx.log(`Answer did not fit the schema (try ${attempt} of ${SHAPE_TRIES}): ${listProblems(problems)}`);
    }
    throw new Error(`Answer did not match the schema after ${SHAPE_TRIES} tries: ${listProblems(problems)}`);
  },
};

/** A branch defined on an AI Router. */
interface Branch {
  name: string;
  description: string;
}

/** Reads the configured branches, tolerating partially filled rows from the editor. */
function branchesOf(node: StepNode): Branch[] {
  const raw = Array.isArray(node.config.branches) ? node.config.branches : [];
  return raw
    .map((b) => (b && typeof b === "object" && !Array.isArray(b) ? { name: toText(b.name).trim(), description: toText(b.description) } : null))
    .filter((b): b is Branch => !!b && /^[\w-]+$/.test(b.name));
}

/**
 * Lets the model choose a branch ("semantic routing"). The model sees the branch names and
 * descriptions and returns `{branch, reason}`; an unknown or failed answer falls back to the
 * last branch so the run always continues on a defined path.
 */
export const aiRouteStep: StepDefinition = {
  type: "ai_route",
  label: "AI Router",
  category: "AI",
  description: "A local model reads the text and picks exactly one of your named branches (e.g. bug / billing / other). The last branch is the fallback.",
  fields: [
    { key: "text", label: "Text to classify", kind: "textarea", template: true },
    { key: "branches", label: "Branches", kind: "branches" },
    { key: "model", label: "Model (blank = the run's model)", kind: "text" },
    { key: "cache", label: "Cache identical inputs", kind: "boolean" },
  ],
  defaults: () => ({
    text: "{{ input.text }}",
    branches: [
      { name: "positive", description: "Happy or satisfied tone" },
      { name: "negative", description: "Complaint or frustration" },
      { name: "other", description: "Anything else" },
    ],
    model: "",
    cache: false,
  }),
  handles: (node) => branchesOf(node).map((b) => b.name),
  cacheable: optedIn,
  usesModel: true,
  retryable: true,
  baseWeightMs: 2000,
  /** Asks the model for a branch and routes on it. */
  async run(config, ctx) {
    const branches = branchesOf({ ...ctx.node, config });
    if (!branches.length) throw new Error("Add at least one branch");
    const fallback = branches[branches.length - 1]!.name;
    const prompt =
      `Classify the text into exactly one branch.\n\nBranches:\n${branches.map((b) => `- ${b.name}: ${b.description}`).join("\n")}\n\n` +
      `Answer as {"branch": "<name>", "reason": "<short reason>"}.\n\nText:\n${toText(config.text)}`;
    let branch = fallback;
    let reason = "fallback";
    try {
      const res = await ctx.ai.chat({ prompt, json: true, temperature: 0, model: toText(config.model) || undefined, signal: ctx.signal });
      const parsed = extractJson(res.text) as { branch?: string; reason?: string };
      const name = toText(parsed.branch).trim().toLowerCase();
      const match = branches.find((b) => b.name.toLowerCase() === name);
      if (match) {
        branch = match.name;
        reason = toText(parsed.reason);
      } else ctx.log(`Model answered '${name}', which is not a branch; using '${fallback}'`);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      ctx.log(`Routing failed (${(err as Error).message}); using '${fallback}'`);
    }
    return { output: { branch, reason }, handles: [branch] };
  },
};
