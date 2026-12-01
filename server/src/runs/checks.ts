/**
 * Workflow tests: an input and the output it once gave, run again after a change to see what
 * differs. AI answers vary from call to call, so this reports differences rather than judging.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Json } from "../engine/types.ts";

export interface Check {
  id: string;
  name: string;
  input: Json;
  expected: Json;
  createdAt: string;
}

export interface Difference {
  path: string;
  expected: Json;
  actual: Json;
}

const LIMIT = 20;

export class CheckRepo {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  list(workflowId: string): Check[] {
    const rows = this.db.prepare("SELECT * FROM workflow_checks WHERE workflow_id = ? ORDER BY created_at").all(workflowId) as { id: string; name: string; input: string; expected: string; created_at: string }[];
    return rows.map((r) => ({ id: r.id, name: r.name, input: JSON.parse(r.input) as Json, expected: JSON.parse(r.expected) as Json, createdAt: r.created_at }));
  }

  add(workflowId: string, name: string, input: Json, expected: Json): Check {
    if (this.list(workflowId).length >= LIMIT) throw new Error(`A workflow can have up to ${LIMIT} tests`);
    const check = { id: `chk_${randomUUID().slice(0, 8)}`, name, input, expected, createdAt: new Date().toISOString() };
    this.db.prepare("INSERT INTO workflow_checks (id, workflow_id, name, input, expected, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(check.id, workflowId, name, JSON.stringify(input), JSON.stringify(expected), check.createdAt);
    return check;
  }

  delete(workflowId: string, id: string): boolean {
    return this.db.prepare("DELETE FROM workflow_checks WHERE workflow_id = ? AND id = ?").run(workflowId, id).changes > 0;
  }
}

const isObject = (v: unknown): v is Record<string, Json> => !!v && typeof v === "object";

/** Where two outputs differ, at most `max` places. */
export function differences(expected: Json, actual: Json, max = 20): Difference[] {
  const out: Difference[] = [];
  const walk = (a: Json, b: Json, path: string) => {
    if (out.length >= max || a === b) return;
    if (isObject(a) && isObject(b) && Array.isArray(a) === Array.isArray(b)) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        walk((a as Record<string, Json>)[k] ?? null, (b as Record<string, Json>)[k] ?? null, Array.isArray(a) ? `${path}[${k}]` : path ? `${path}.${k}` : k);
      }
      return;
    }
    out.push({ path: path || "output", expected: a, actual: b });
  };
  walk(expected, actual, "");
  return out;
}
