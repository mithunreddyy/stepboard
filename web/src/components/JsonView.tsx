/**
 * Read-only JSON display: short strings inline, everything else pretty-printed.
 */
import type { Json } from "../types.ts";

/** Pretty-prints a JSON value inside a scrollable block. */
export function JsonView({ value, empty = "Nothing yet" }: { value: Json | undefined; empty?: string }) {
  if (value === undefined) return <p className="muted">{empty}</p>;
  if (typeof value === "string" && value.length < 2000) return <pre className="json json-text">{value}</pre>;
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}
