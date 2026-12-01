/**
 * `npm run backup` takes a backup now. `npm run restore` lists backups; `npm run restore -- <name>`
 * puts one back. Uses STEPBOARD_DB, PORT and HOST as the server does.
 */
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { listBackups, restoreBackup, takeBackup } from "../src/db/backup.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dbPath = process.env.STEPBOARD_DB ?? join(root, "data", "stepboard.db");
const filesDir = join(dirname(dbPath), "files");
const dir = join(dirname(dbPath), "backups");
const [command, name] = process.argv.slice(2);

/** Whether something is listening where the server would. */
function inUse(): Promise<boolean> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", (err: NodeJS.ErrnoException) => (err.code === "EADDRINUSE" ? done(true) : fail(err)));
    probe.listen(Number(process.env.PORT ?? 4317), process.env.HOST ?? "127.0.0.1", () => probe.close(() => done(false)));
  });
}

if (command === "backup") {
  const db = new DatabaseSync(dbPath, { readOnly: false });
  console.log(`Saved ${takeBackup(db, filesDir, dir, "manual", 10).path}`);
  db.close();
} else if (!name) {
  const all = listBackups(dir);
  console.log(all.length ? all.map((b) => b.name).join("\n") : `No backups in ${dir}`);
  if (all.length) console.log("\nTo put one back, stop StepBoard, then: npm run restore -- <name>");
} else {
  const backup = listBackups(dir).find((b) => b.name === name);
  if (!backup) {
    console.error(`No backup called ${name} in ${dir}`);
    process.exit(1);
  }
  if (await inUse()) {
    console.error("StepBoard looks to be running. Stop it first, then restore.");
    process.exit(1);
  }
  const aside = restoreBackup(backup.path, dbPath, filesDir);
  console.log(`Restored ${name}.${aside ? ` The database it replaced is at ${aside}` : ""}`);
}
