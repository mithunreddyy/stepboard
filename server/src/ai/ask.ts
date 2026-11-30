/**
 * Asks a model for JSON of a given shape: the answer is parsed and checked, and a wrong or
 * unparseable answer is asked again with the problems listed, up to two more times.
 */
import type { StepContext } from "../engine/step-definition.ts";
import type { Json } from "../engine/types.ts";
import { extractJson } from "./provider.ts";
import { validateShape } from "./schema.ts";

/** Model calls allowed for one answer: the first plus two re-asks. */
export const SHAPE_TRIES = 3;
/** Problems quoted back to the model and in the error. */
export const SHOWN_PROBLEMS = 5;

/** Up to five problems, with a count of the rest. */
export function listProblems(problems: string[]): string {
  const shown = problems.slice(0, SHOWN_PROBLEMS).join("; ");
  return problems.length > SHOWN_PROBLEMS ? `${shown} (and ${problems.length - SHOWN_PROBLEMS} more)` : shown;
}

export interface ShapeRequest {
  prompt: string;
  system?: string;
  /** The shape the answer must fit; null means any JSON. */
  schema: Json | null;
  model?: string;
  temperature?: number;
}

/** The checked answer, with its raw text and the model that gave it. */
export async function askForShape(ctx: Pick<StepContext, "ai" | "signal" | "log">, req: ShapeRequest): Promise<{ text: string; data: Json; model: string }> {
  const schema = req.schema && typeof req.schema === "object" && !Array.isArray(req.schema) ? req.schema : null;
  let problems: string[] = [];
  for (let attempt = 1; attempt <= SHAPE_TRIES; attempt++) {
    const text = attempt === 1 ? req.prompt : `${req.prompt}\n\nYour previous answer did not fit the required shape:\n${problems.slice(0, SHOWN_PROBLEMS).map((p) => `- ${p}`).join("\n")}\nAnswer again with JSON that fits.`;
    const res = await ctx.ai.chat({ prompt: text, system: req.system, model: req.model, json: true, ...(schema ? { schema } : {}), temperature: req.temperature, signal: ctx.signal });
    ctx.log(`${res.model} answered in ${res.ms} ms`);
    let data: Json;
    try {
      data = extractJson(res.text) as Json;
      problems = schema ? validateShape(data, schema) : [];
    } catch {
      data = null;
      problems = ["$: expected JSON, got text"];
    }
    if (!problems.length) return { text: res.text.trim(), data, model: res.model };
    ctx.log(`Answer did not fit the schema (try ${attempt} of ${SHAPE_TRIES}): ${listProblems(problems)}`);
  }
  throw new Error(`Answer did not match the schema after ${SHAPE_TRIES} tries: ${listProblems(problems)}`);
}
