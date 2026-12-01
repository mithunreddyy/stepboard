/**
 * Backups: a consistent copy of the database and the uploaded files, and putting one back.
 *
 * A backup is a folder `<backups>/<time>-<kind>/` holding `stepboard.db` and `files/`. File bytes
 * are stored under their hash and never change, so they are hard-linked where the disk allows.
 * Cached step results are left out: they can be made again and would dwarf everything else.
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** `daily` is taken on a timer, `upgrade` before the schema changes, `manual` on request. */
export type BackupKind = "daily" | "upgrade" | "manual";

export interface Backup {
  name: string;
  path: string;
  kind: BackupKind;
  takenAt: Date;
}

const NAME = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z-(daily|upgrade|manual)$/;

/** Backups in `dir`, newest first. Unfinished ones are ignored. */
export function listBackups(dir: string): Backup[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((name) => {
      const m = NAME.exec(name);
      return m ? [{ name, path: join(dir, name), kind: m[6] as BackupKind, takenAt: new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) }] : [];
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}

/** Links each file of `from` that `to` lacks, copying where a link is not possible. */
function copyBlobs(from: string, to: string): void {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const f of readdirSync(from)) {
    if (existsSync(join(to, f))) continue;
    try {
      linkSync(join(from, f), join(to, f));
    } catch {
      copyFileSync(join(from, f), join(to, f));
    }
  }
}

/** Copies the database and files into a new backup, then drops all but the `keep` newest of its kind. */
export function takeBackup(db: DatabaseSync, filesDir: string, dir: string, kind: BackupKind, keep: number, now = new Date()): Backup {
  const name = `${now.toISOString().replace(/[:.]/g, "-")}-${kind}`;
  const partial = join(dir, `${name}.partial`);
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true, mode: 0o700 });
  const copy = join(partial, "stepboard.db");
  // Consistent even while the database is in use.
  db.prepare("VACUUM INTO ?").run(copy);
  const trimmed = new DatabaseSync(copy);
  try {
    if (trimmed.prepare("SELECT 1 FROM sqlite_master WHERE name = 'step_cache'").get()) trimmed.exec("DELETE FROM step_cache; VACUUM");
  } finally {
    trimmed.close();
  }
  copyBlobs(filesDir, join(partial, "files"));
  renameSync(partial, join(dir, name));
  for (const old of listBackups(dir).filter((b) => b.kind === kind).slice(Math.max(1, keep))) rmSync(old.path, { recursive: true, force: true });
  return { name, path: join(dir, name), kind, takenAt: now };
}

/**
 * Puts a backup in place of the database. Nothing may be using the database. The current one is
 * set aside next to it, so a restore can itself be undone; the returned path says where.
 */
export function restoreBackup(backup: string, dbPath: string, filesDir: string, now = new Date()): string | null {
  const source = join(backup, "stepboard.db");
  if (!existsSync(source)) throw new Error(`${backup} is not a backup: it has no stepboard.db`);
  const check = new DatabaseSync(source, { readOnly: true });
  try {
    const result = check.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (result.integrity_check !== "ok") throw new Error(`The backup's database is damaged: ${result.integrity_check}`);
  } finally {
    check.close();
  }
  let aside: string | null = null;
  if (existsSync(dbPath)) {
    aside = `${dbPath}.before-restore-${now.toISOString().replace(/[:.]/g, "-")}`;
    // The write-ahead log belongs to the database it sits beside, so it moves with it.
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, aside + suffix);
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
  copyFileSync(source, dbPath);
  copyBlobs(join(backup, "files"), filesDir);
  return aside;
}
