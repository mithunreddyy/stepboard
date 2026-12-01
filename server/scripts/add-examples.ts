/**
 * Adds example workflows by id to an existing board, skipping ids it already has:
 *   node server/scripts/add-examples.ts wf_job_search wf_job_score wf_job_application
 * Uses STEPBOARD_DB (default ./data/stepboard.db), like the server.
 */
import { dirname, join } from "node:path";
import { addExamples } from "../src/app.ts";
import { takeBackup } from "../src/db/backup.ts";
import { openDatabase } from "../src/db/database.ts";
import { WorkflowRepo } from "../src/db/repositories.ts";

const ids = process.argv.slice(2);
if (!ids.length) {
  console.error("Name the example ids to add, e.g. wf_job_search");
  process.exit(1);
}
const dbPath = process.env.STEPBOARD_DB ?? "./data/stepboard.db";
const db = openDatabase(dbPath, (old) => void takeBackup(old, join(dirname(dbPath), "files"), join(dirname(dbPath), "backups"), "upgrade", 3));
const added = addExamples(new WorkflowRepo(db), join(import.meta.dirname, "..", "..", "examples"), ids);
db.close();
console.log(added.length ? `Added ${added.join(", ")}` : "Nothing to add: those workflows are already on the board");
