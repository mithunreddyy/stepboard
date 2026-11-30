/**
 * Drafts the Fields of a Read file step from a plain-language description: the local model
 * proposes a JSON Schema in the subset StepBoard checks, and a draft that does not pass the
 * checker is asked again once.
 */
import type { AiProvider } from "../ai/provider.ts";
import { extractJson } from "../ai/provider.ts";
import { checkSchema, SUPPORTED_KEYWORDS } from "../ai/schema.ts";
import type { Json, JsonObject } from "../engine/types.ts";

/** Characters of the file shown to the model as a sample. */
export const DRAFT_SAMPLE_CHARS = 2_000;

export async function draftSchema(ai: AiProvider, description: string, opts: { sample?: string; model?: string }): Promise<JsonObject> {
  const base = [
    "Write a JSON Schema for the JSON answer described below.",
    `Use only these keywords: ${SUPPORTED_KEYWORDS.join(", ")}. The top level is an object with "properties" and "required".`,
    "Answer only with the schema.",
    `Description: ${description}`,
    ...(opts.sample ? [`The file starts like this:\n${opts.sample.slice(0, DRAFT_SAMPLE_CHARS)}`] : []),
  ].join("\n\n");
  let errors: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = attempt === 1 ? base : `${base}\n\nYour previous schema had these problems:\n${errors.map((e) => `- ${e}`).join("\n")}\nWrite it again.`;
    const res = await ai.chat({ prompt, json: true, temperature: 0, model: opts.model });
    let draft: Json;
    try {
      draft = extractJson(res.text) as Json;
    } catch {
      errors = ["the answer was not JSON"];
      continue;
    }
    errors = checkSchema(draft).errors;
    // A model sometimes answers with example data instead of a schema; its keys would all be ignored.
    const props = draft && typeof draft === "object" && !Array.isArray(draft) ? (draft as JsonObject).properties : undefined;
    const isObjectSchema = !!draft && typeof draft === "object" && !Array.isArray(draft) && (draft as JsonObject).type === "object" && !!props && typeof props === "object" && !Array.isArray(props) && Object.keys(props).length > 0;
    if (!errors.length && !isObjectSchema) errors = ['$: a schema needs "type": "object" and at least one entry in "properties"'];
    if (!errors.length) return draft as JsonObject;
  }
  throw new Error(`Could not draft fields: ${errors.join("; ")}`);
}
