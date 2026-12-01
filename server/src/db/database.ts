/**
 * SQLite via Node's built-in `node:sqlite` (no native addon to install).
 * Schema changes are an ordered list of migrations tracked with `PRAGMA user_version`.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Ordered migrations; index + 1 is the schema version after applying it. Never edit old entries. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    graph TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    workflow_version INTEGER NOT NULL,
    graph TEXT NOT NULL,
    status TEXT NOT NULL,
    trigger TEXT NOT NULL,
    input TEXT NOT NULL,
    output TEXT,
    error TEXT,
    parent_run_id TEXT,
    forked_from TEXT,
    use_cache INTEGER NOT NULL DEFAULT 1,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX runs_by_workflow ON runs (workflow_id, started_at DESC);
  CREATE INDEX runs_by_status ON runs (status);
  CREATE TABLE run_events (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ts TEXT NOT NULL,
    type TEXT NOT NULL,
    node_id TEXT,
    data TEXT,
    PRIMARY KEY (run_id, seq)
  );
  CREATE TABLE step_cache (
    key TEXT PRIMARY KEY,
    result TEXT NOT NULL,
    created_at TEXT NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE step_stats (
    workflow_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    ewma_ms REAL NOT NULL,
    samples INTEGER NOT NULL,
    PRIMARY KEY (workflow_id, node_id)
  );
  CREATE TABLE approvals (
    run_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    message TEXT NOT NULL,
    details TEXT,
    status TEXT NOT NULL,
    decision TEXT,
    comment TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    PRIMARY KEY (run_id, node_id)
  );
  `,
  // 2: the model chosen for AI steps when a run was started (NULL = provider default).
  `ALTER TABLE runs ADD COLUMN model TEXT;`,
  // 3: secrets, trigger cursors, and per-workflow webhook secrets.
  `
  CREATE TABLE secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE trigger_state (workflow_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (workflow_id, kind));
  ALTER TABLE workflows ADD COLUMN hook_secret TEXT;
  `,
  // 4: workflow memory (Remember step) and identities already passed on by Only new items.
  `
  CREATE TABLE workflow_memory (workflow_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (workflow_id, key));
  CREATE TABLE seen_items (workflow_id TEXT NOT NULL, step_id TEXT NOT NULL, identity TEXT NOT NULL, seen_at TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (workflow_id, step_id, identity));
  CREATE INDEX seen_items_newest ON seen_items (workflow_id, step_id, seq DESC);
  `,
  // 5: the Files library, file texts by version, and the versions each run froze.
  `
  CREATE TABLE files (name TEXT PRIMARY KEY, type TEXT NOT NULL, original_name TEXT NOT NULL, size INTEGER NOT NULL, bytes_hash TEXT NOT NULL, version TEXT NOT NULL, edited INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE file_texts (version TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL, data TEXT, PRIMARY KEY (version, type));
  CREATE TABLE run_files (run_id TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL, type TEXT NOT NULL, PRIMARY KEY (run_id, name));
  `,
  // 6: settings changed from the board (the AI provider and its key).
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 7: what retention needs: when a cached result was last used, and a way to find child runs.
  `
  ALTER TABLE step_cache ADD COLUMN used_at TEXT;
  CREATE INDEX runs_by_parent ON runs (parent_run_id);
  `,
  // 8: earlier states of a workflow's graph, so a bad edit can be taken back after a reload.
  `
  CREATE TABLE workflow_versions (workflow_id TEXT NOT NULL, version INTEGER NOT NULL, graph TEXT NOT NULL, saved_at TEXT NOT NULL, PRIMARY KEY (workflow_id, version));
  `,
  // 9: saved inputs and outputs to run a workflow against after changing it.
  `
  CREATE TABLE workflow_checks (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, name TEXT NOT NULL, input TEXT NOT NULL, expected TEXT NOT NULL, created_at TEXT NOT NULL);
  `,
];

/**
 * Opens (creating if needed) the database file and brings the schema up to date.
 * `beforeUpgrade` is called first when an existing database is about to be changed.
 */
export function openDatabase(path: string, beforeUpgrade?: (db: DatabaseSync) => void): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version > 0 && version < MIGRATIONS.length) beforeUpgrade?.(db);
  migrate(db);
  return db;
}

/** Applies pending migrations inside a transaction each. */
export function migrate(db: DatabaseSync, to = MIGRATIONS.length): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = row.user_version; v < to; v++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}
