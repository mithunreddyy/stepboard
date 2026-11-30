/**
 * Read file: turns one of the workflow's linked files into the text, the parsed CSV/JSON value,
 * or the fields the user described, checked against a shape. Cached by the file's version, so an
 * unchanged file is read by the model once.
 */
import { askForShape } from "../ai/ask.ts";
import { SUPPORTED_KEYWORDS } from "../ai/schema.ts";
import { toText } from "../engine/expression.ts";
import type { StepDefinition, StepResult } from "../engine/step-definition.ts";
import type { Json } from "../engine/types.ts";
import { checkSchemaField, schemaFields } from "./ai.ts";

/** Most characters of a file sent to the model. */
export const MAX_MODEL_CHARS = 24_000;

export const readFileStep: StepDefinition = {
  type: "read_file",
  label: "Read file",
  category: "Data",
  description:
    "Reads one of the workflow's files. Blank description: the text. With a description: the fields you describe, as JSON, checked against Fields and asked again when they don't fit. CSV and JSON files come back as data without a model. Cached until the file changes.",
  fields: [
    { key: "file", label: "File", kind: "workflowFile" },
    { key: "describe", label: "What to get out of it", kind: "textarea", help: "Blank returns the text" },
    { key: "schema", label: "Fields", kind: "json", help: `The shape the answer must have, as JSON Schema. Checked: ${SUPPORTED_KEYWORDS.join(", ")}.` },
    { key: "model", label: "Model (blank = the run's model)", kind: "text" },
  ],
  defaults: () => ({ file: "", describe: "", schema: null, model: "" }),
  outputFields: () => ["text", "data", "file"],
  dataFields: (node) => schemaFields(node.config.schema),
  handles: () => null,
  cacheable: () => true,
  usesModel: true,
  retryable: true,
  baseWeightMs: 2500,
  validate: (node) => checkSchemaField(node, node.config.schema, "Fields"),
  cacheExtra: (config, files) => files[toText(config.file)]?.version ?? null,
  async run(config, ctx): Promise<StepResult> {
    const name = toText(config.file);
    const f = ctx.files[name];
    if (!f) throw new Error(`Read file: '${name}' is not one of this workflow's files`);
    const file = { name: f.name, hash: f.version };
    if (f.type === "csv" || f.type === "json") return { output: { data: f.data, text: f.text, file } };
    const describe = toText(config.describe).trim();
    if (!describe) return { output: { text: f.text, file } };
    const schema = config.schema && typeof config.schema === "object" && !Array.isArray(config.schema) && Object.keys(config.schema).length ? (config.schema as Json) : null;
    let text = f.text;
    if (text.length > MAX_MODEL_CHARS) {
      ctx.log(`Sent the first ${MAX_MODEL_CHARS} of ${text.length} characters to the model`);
      text = text.slice(0, MAX_MODEL_CHARS);
    }
    const prompt = [describe, schema ? `Return JSON with exactly these fields:\n${JSON.stringify(schema)}` : "Answer with JSON.", `File "${f.name}":\n${text}`].join("\n\n");
    const answer = await askForShape(ctx, { prompt, system: "You read a file and answer only with JSON.", schema, model: toText(config.model) || undefined, temperature: 0 });
    return { output: { data: answer.data, file } };
  },
};
