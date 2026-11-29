/**
 * Starts the API server (with --watch) and the Vite dev server together, prefixing each
 * line with its source, and stops both when either exits or on Ctrl+C.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Spawn node directly (not npm) so this works when PATH lacks npm, e.g. under GUI launchers.
const procs = [
  ["api", ["--watch", "src/index.ts"], join(root, "server")],
  ["web", [join(root, "web/node_modules/vite/bin/vite.js")], join(root, "web")],
].map(([name, args, cwd]) => {
  const p = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env });
  /** Writes child output line by line with a name prefix. */
  const pipe = (stream, out) => stream.on("data", (b) => b.toString().split(/\r?\n/).filter(Boolean).forEach((l) => out.write(`[${name}] ${l}\n`)));
  pipe(p.stdout, process.stdout);
  pipe(p.stderr, process.stderr);
  p.on("exit", (code) => {
    console.log(`[${name}] exited with ${code}`);
    shutdown();
  });
  return p;
});

/** Stops every child process once. */
function shutdown() {
  for (const p of procs) if (p.exitCode === null) p.kill("SIGTERM");
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
