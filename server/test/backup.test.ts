/**
 * Backups: a round trip, rotation, and the copy taken before the schema changes.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { listBackups, restoreBackup, takeBackup } from "../src/db/backup.ts";
import { migrate } from "../src/db/database.ts";

async function inTemp(check: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), "stepboard-backup-"));
  try {
    await check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const empty = { nodes: [], edges: [] };
const open = (dir: string) => createApp({ dbPath: join(dir, "stepboard.db"), ai: new MockProvider(), cron: false });

test("a restored backup brings back workflows and files, and sets the replaced database aside", () =>
  inTemp(async (dir) => {
    let app = open(dir);
    app.workflows.create({ id: "kept", name: "Kept", graph: empty });
    app.files.put("notes", "notes.txt", Buffer.from("remember me"));
    const backup = app.backup("manual");
    app.workflows.delete("kept");
    app.files.delete("notes");
    app.workflows.create({ id: "later", name: "Made after the backup", graph: empty });
    await app.close();

    const aside = restoreBackup(backup.path, join(dir, "stepboard.db"), join(dir, "files"));
    app = open(dir);
    assert.ok(app.workflows.get("kept"));
    assert.equal(app.workflows.get("later"), undefined);
    assert.equal(Buffer.from(app.files.bytes("notes")!).toString(), "remember me");
    await app.close();
    const replaced = new DatabaseSync(aside!);
    assert.ok(replaced.prepare("SELECT 1 FROM workflows WHERE id = 'later'").get());
    replaced.close();
  }));

test("cached results are left out, and only the newest of each kind are kept", () =>
  inTemp((dir) => {
    const db = new DatabaseSync(join(dir, "a.db"));
    db.exec("CREATE TABLE step_cache (key TEXT); INSERT INTO step_cache VALUES ('x')");
    const backups = join(dir, "backups");
    takeBackup(db, join(dir, "files"), backups, "upgrade", 2, new Date("2026-01-01T00:00:00Z"));
    for (const day of [2, 3, 4]) takeBackup(db, join(dir, "files"), backups, "daily", 2, new Date(`2026-01-0${day}T00:00:00Z`));
    assert.deepEqual(listBackups(backups).map((b) => `${b.takenAt.getUTCDate()} ${b.kind}`), ["4 daily", "3 daily", "1 upgrade"]);
    const copy = new DatabaseSync(join(listBackups(backups)[0]!.path, "stepboard.db"));
    assert.equal((copy.prepare("SELECT COUNT(*) n FROM step_cache").get() as { n: number }).n, 0);
    copy.close();
    assert.equal((db.prepare("SELECT COUNT(*) n FROM step_cache").get() as { n: number }).n, 1);
    db.close();
  }));

test("an older database is copied before it is upgraded; a new one is not", () =>
  inTemp(async (dir) => {
    await open(dir).close();
    assert.ok(!existsSync(join(dir, "backups")));
    rmSync(join(dir, "stepboard.db"));
    const db = new DatabaseSync(join(dir, "stepboard.db"));
    migrate(db, 6);
    db.close();
    await open(dir).close();
    assert.deepEqual(listBackups(join(dir, "backups")).map((b) => b.kind), ["upgrade"]);
  }));

test("a daily backup is taken only when the last one is a day old", () =>
  inTemp(async (dir) => {
    const app = open(dir);
    assert.ok(app.backupIfDue(new Date("2026-03-01T10:00:00Z")));
    assert.equal(app.backupIfDue(new Date("2026-03-01T20:00:00Z")), null);
    assert.ok(app.backupIfDue(new Date("2026-03-02T11:00:00Z")));
    await app.close();
  }));
