/**
 * AI steps backed by local open-source models (see ai/provider.ts).
 *
 * Caching is opt-in (`config.cache`) because model output is non-deterministic unless the
 * temperature is 0; with caching on, re-running an unchanged prompt costs nothing.
 */
import { extractJson } from "../ai/provider.ts";
import { askForShape } from "../ai/ask.ts";
import { checkSchema, SUPPORTED_KEYWORDS } from "../ai/schema.ts";
import type { StepDefinition } from "../engine/step-definition.ts";
import { toText } from "../engine/expression.ts";
import type { Issue, Json, JsonObject, StepNode } from "../engine/types.ts";

/** True when the node opted into memoisation. */
function optedIn(node: StepNode): boolean {
  return node.config.cache === true;
}

/** The schema to check answers against, or null when there is none to apply. */
function schemaOf(config: JsonObject): JsonObject | null {
  const s = config.schema;
  return config.json === true && s && typeof s === "object" && !Array.isArray(s) && Object.keys(s).length ? (s as JsonObject) : null;
}

/** Board checks for a schema field, with messages prefixed by `label`. */
export function checkSchemaField(node: StepNode, s: Json | undefined, label: string): Issue[] {
  if (s === null || s === undefined || s === "") return [];
  const { errors, ignored } = checkSchema(s);
  return [
    ...errors.map((m) => ({ level: "error" as const, nodeId: node.id, message: `${label}: ${m}` })),
    ...(ignored.length ? [{ level: "warning" as const, nodeId: node.id, message: `${label} ignores: ${ignored.join(", ")}` }] : []),
  ];
}

/** Board checks for the schema field; only applies while JSON output is on. */
function checkLlm(node: StepNode): Issue[] {
  return node.config.json === true ? checkSchemaField(node, node.config.schema, "Schema") : [];
}

/** The property names a JSON Schema object declares, or null when it declares none. */
export function schemaFields(schema: Json | undefined): string[] | null {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  const props = (schema as JsonObject).properties;
  return props && typeof props === "object" && !Array.isArray(props) && Object.keys(props).length ? Object.keys(props) : null;
}

/** A prompt → text or JSON step. */
export const llmStep: StepDefinition = {
  type: "llm",
  label: "AI Prompt",
  category: "AI",
  description: "Sends a prompt to your AI model (Ollama by default). With JSON output on, the answer is parsed into structured data you can reference downstream.",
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
  // With JSON output and a schema listing properties, `data` has exactly those fields.
  dataFields: (node) => (node.config.json === true ? schemaFields(node.config.schema) : null),
  outputFields: () => ["text", "data", "model"],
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
    const answer = await askForShape(ctx, {
      prompt,
      system: toText(config.system) || undefined,
      schema,
      model: toText(config.model) || undefined,
      temperature: config.temperature === null || config.temperature === undefined ? undefined : Number(config.temperature),
    });
    return { output: answer };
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
  description: "The AI model reads the text and picks exactly one of your named branches (e.g. bug / billing / other). The last branch is the fallback.",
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
  outputFields: () => ["branch", "reason"],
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
      // A rejected key or unknown model is a setup mistake; routing to the fallback would hide it.
      if (ctx.signal.aborted || (err as { permanent?: boolean }).permanent) throw err;
      ctx.log(`Routing failed (${(err as Error).message}); using '${fallback}'`);
    }
    return { output: { branch, reason }, handles: [branch] };
  },
};
