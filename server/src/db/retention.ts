/**
 * Keeps the database from growing without end: old runs and little-used cached results are deleted.
 * Deleted pages are reused by later writes, so the file levels off rather than shrinking.
 */
import type { DatabaseSync } from "node:sqlite";

export interface Retention {
  /** Newest top-level runs kept per workflow; 0 keeps everything. */
  keepRuns: number;
  /** Failed or interrupted runs kept per workflow even when older than that. */
  keepFailed: number;
  /** Cached step results kept, in bytes of stored text; 0 means no limit. */
  cacheBytes: number;
}

export const DEFAULT_RETENTION: Retention = { keepRuns: 200, keepFailed: 50, cacheBytes: 200_000_000 };

/** Runs deleted per transaction, so a large backlog never blocks the server for long. */
const BATCH = 100;

const ACTIVE = ["queued", "running", "waiting"];

/** Size of the cached results. */
export function cacheSize(db: DatabaseSync): number {
  return (db.prepare("SELECT COALESCE(SUM(length(result)), 0) AS n FROM step_cache").get() as { n: number }).n;
}

/** Old top-level runs; child runs live and die with their parent. */
function expired(db: DatabaseSync, r: Retention): string[] {
  const rows = db
    .prepare(
      `WITH top AS (
         SELECT id, status,
           ROW_NUMBER() OVER newest AS n,
           SUM(status IN ('failed', 'interrupted')) OVER newest AS failures
         FROM runs
         WHERE parent_run_id IS NULL OR parent_run_id NOT IN (SELECT id FROM runs)
         WINDOW newest AS (PARTITION BY workflow_id ORDER BY started_at DESC, rowid DESC ROWS UNBOUNDED PRECEDING)
       )
       SELECT id FROM top
       WHERE n > ? AND status NOT IN ('queued', 'running', 'waiting')
         AND NOT (status IN ('failed', 'interrupted') AND failures <= ?)`,
    )
    .all(r.keepRuns, r.keepFailed) as { id: string }[];
  return rows.map((x) => x.id);
}

/** Deletes one run and its descendants, unless any of them is still going. */
function deleteTree(db: DatabaseSync, id: string): void {
  const tree = db
    .prepare("WITH RECURSIVE tree(id) AS (VALUES (?) UNION SELECT r.id FROM runs r JOIN tree t ON r.parent_run_id = t.id) SELECT r.id, r.status FROM runs r JOIN tree USING (id)")
    .all(id) as { id: string; status: string }[];
  if (tree.some((x) => ACTIVE.includes(x.status))) return;
  for (const { id: runId } of tree) {
    for (const table of ["run_events", "run_files", "approvals"]) db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
    db.prepare("DELETE FROM runs WHERE id = ?").run(runId);
  }
}

/** One pass. `stopped` lets shutdown end it between batches. */
export async function prune(db: DatabaseSync, r: Retention, stopped: () => boolean = () => false): Promise<void> {
  if (r.keepRuns > 0) {
    const ids = expired(db, r);
    for (let i = 0; i < ids.length; i += BATCH) {
      if (stopped()) return;
      db.exec("BEGIN");
      try {
        for (const id of ids.slice(i, i + BATCH)) deleteTree(db, id);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      await new Promise((next) => setImmediate(next));
    }
  }
  if (stopped()) return;
  if (r.cacheBytes > 0) {
    db.prepare(
      `DELETE FROM step_cache WHERE key IN (
         SELECT key FROM (SELECT key, SUM(length(result)) OVER (ORDER BY COALESCE(used_at, created_at) DESC, rowid DESC) AS total FROM step_cache)
         WHERE total > ?)`,
    ).run(r.cacheBytes);
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;");
}
