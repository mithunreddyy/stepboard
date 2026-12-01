/**
 * What model calls spent. Pure, so the server's reports and the board's console add it up the same
 * way. Counts come only from the service's own answers; nothing is estimated or priced here.
 */
import type { RunEvent } from "./types.ts";

/** One answer's own figures. `cost` is in whatever unit the service bills in. */
export interface CallUsage {
  inputTokens: number;
  outputTokens: number;
  cost?: number;
}

export type Usage = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cost?: number;
  /** Calls with no token counts, and calls with no cost. */
  unreported: number;
  unpriced: number;
};

export const oneCall = (u?: CallUsage): Usage => ({
  calls: 1,
  inputTokens: u?.inputTokens ?? 0,
  outputTokens: u?.outputTokens ?? 0,
  ...(u?.cost === undefined ? {} : { cost: u.cost }),
  unreported: u ? 0 : 1,
  unpriced: u?.cost === undefined ? 1 : 0,
});

export function addUsage(a: Usage | null | undefined, b: Usage): Usage {
  if (!a) return b;
  const cost = a.cost === undefined && b.cost === undefined ? undefined : (a.cost ?? 0) + (b.cost ?? 0);
  return {
    calls: a.calls + b.calls,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cost === undefined ? {} : { cost }),
    unreported: a.unreported + b.unreported,
    unpriced: a.unpriced + b.unpriced,
  };
}

type Spent = { usage?: Usage; childUsage?: Usage };

/** What one journaled step spent, its child runs included as far as it saw them finish. */
export function usageOf(e: RunEvent | undefined): Usage | null {
  const { usage, childUsage } = (e?.data ?? {}) as Spent;
  return childUsage ? addUsage(usage, childUsage) : (usage ?? null);
}

/** A total, or null when no call reported anything. */
function total(parts: (Usage | null | undefined)[]): Usage | null {
  let sum: Usage | null = null;
  for (const u of parts) if (u) sum = addUsage(sum, u);
  return sum && sum.unreported < sum.calls ? sum : null;
}

/** A run's total from its own journal. A step that stopped early may have missed some child runs. */
export const totalUsage = (events: RunEvent[]) => total(events.map(usageOf));

/** Only the calls these events made themselves: add up a run and all its descendants with this. */
export const callUsage = (events: RunEvent[]) => total(events.map((e) => (e.data as Spent | undefined)?.usage));

const count = (n: number) => n.toLocaleString("en-US");

/** "110 tokens (100 in, 10 out)", saying when some calls are missing from the figure. */
export function formatTokens(u: Usage): string {
  const missing = u.unreported ? `, not counting ${u.unreported} ${u.unreported === 1 ? "call" : "calls"} the service didn't measure` : "";
  return `${count(u.inputTokens + u.outputTokens)} tokens (${count(u.inputTokens)} in, ${count(u.outputTokens)} out)${missing}`;
}

export const shortTokens = (u: Usage) => `${count(u.inputTokens + u.outputTokens)} tokens`;

export function formatCost(u: Usage): string | null {
  if (u.cost === undefined) return null;
  const amount = String(Number(u.cost.toPrecision(4)));
  return u.unpriced ? `at least ${amount}` : amount;
}
