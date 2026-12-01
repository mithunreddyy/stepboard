/**
 * A limit on the AI tokens a run may use. One budget is shared by a run and every child run it
 * starts, so a fan-out cannot each spend the whole amount.
 *
 * The services only say what a call cost once it has answered, so the limit stops the next call:
 * calls already under way finish, and the total can pass the limit by what they use.
 */
import type { AiProvider } from "../ai/provider.ts";
import { StepError } from "./step-error.ts";

export class Budget {
  readonly limit: number;
  private used: number;
  /** A limit set further up, which what is spent here also counts against. */
  private parent?: Budget;

  constructor(limit: number, parent?: Budget, used = 0) {
    this.limit = limit;
    this.parent = parent;
    this.used = used;
  }

  check(): void {
    if (this.used >= this.limit) {
      throw new StepError(`The run reached its limit of ${this.limit.toLocaleString("en-US")} AI tokens (${this.used.toLocaleString("en-US")} used). Raise it on the trigger step.`, { permanent: true });
    }
    this.parent?.check();
  }

  add(tokens: number): void {
    this.used += tokens;
    this.parent?.add(tokens);
  }
}

/** The provider with every call checked against, and counted into, the budget. */
export function budgeted(ai: AiProvider, budget: Budget, unmeasured: () => void): AiProvider {
  return {
    name: ai.name,
    get defaultModel() {
      return ai.defaultModel;
    },
    listModels: () => ai.listModels(),
    chat: async (req) => {
      budget.check();
      const answer = await ai.chat(req);
      if (answer.usage) budget.add(answer.usage.inputTokens + answer.usage.outputTokens);
      else unmeasured();
      return answer;
    },
  };
}
