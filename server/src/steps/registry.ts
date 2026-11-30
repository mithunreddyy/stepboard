/**
 * The step catalogue. Adding a step type = writing a StepDefinition and listing it here.
 */
import type { StepDefinition, StepRegistry } from "../engine/step-definition.ts";
import { aiRouteStep, llmStep } from "./ai.ts";
import { codeStep, conditionStep, delayStep, outputStep, transformStep, triggerStep } from "./core.ts";
import { approvalStep, mapStep } from "./flow.ts";
import { httpStep } from "./integration.ts";
import { readFileStep } from "./files.ts";
import { onlyNewStep, rememberStep } from "./memory.ts";

/** All built-in step definitions in palette order. */
export const BUILTIN_STEPS: StepDefinition[] = [
  triggerStep,
  transformStep,
  codeStep,
  rememberStep,
  onlyNewStep,
  readFileStep,
  conditionStep,
  llmStep,
  aiRouteStep,
  httpStep,
  mapStep,
  approvalStep,
  delayStep,
  outputStep,
];

/** Builds a registry (type → definition) from a list of definitions. */
export function createRegistry(steps: StepDefinition[] = BUILTIN_STEPS): StepRegistry {
  return new Map(steps.map((s) => [s.type, s]));
}

/** Serialisable catalogue for the board's palette and inspector forms. */
export function describeCatalog(registry: StepRegistry) {
  return [...registry.values()].map((s) => ({
    type: s.type,
    label: s.label,
    category: s.category,
    description: s.description,
    fields: s.fields,
    defaults: s.defaults(),
    retryable: s.retryable,
    staticHandles: s.type === "ai_route" ? null : s.handles({ id: "x", type: s.type, name: "", config: s.defaults(), position: { x: 0, y: 0 } }),
    dynamicHandles: s.type === "ai_route",
  }));
}
