/**
 * Optional PDF: compiles the report's LaTeX with a TeX engine already on PATH. StepBoard never
 * installs one; without it the report page offers Print instead.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const ENGINES = ["tectonic", "latexmk", "pdflatex"];
const TIMEOUT_MS = 60_000;

/** Absolute path of an executable on PATH, or null. */
function onPath(cmd: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, cmd);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      /* not here */
    }
  }
  return null;
}

/** The first engine found, in order of preference; `lookup` is injectable for tests. */
export function findEngine(lookup: (cmd: string) => string | null = onPath): string | null {
  for (const e of ENGINES) {
    const found = lookup(e);
    if (found) return found;
  }
  return null;
}

/** Runs one engine pass in `cwd`; rejects with the tail of its log on failure or timeout. */
function run(engine: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(engine, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    p.stdout.on("data", (b: Buffer) => (log = (log + b.toString()).slice(-4000)));
    p.stderr.on("data", (b: Buffer) => (log = (log + b.toString()).slice(-4000)));
    const timer = setTimeout(() => p.kill("SIGKILL"), TIMEOUT_MS);
    p.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`The TeX engine failed (exit ${code}): ${log.split("\n").slice(-8).join(" ").trim()}`));
    });
  });
}

/** Compiles in a fresh temp folder that is always removed afterwards. */
export async function compilePdf(tex: string, engine: string): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), "stepboard-pdf-"));
  try {
    writeFileSync(join(dir, "report.tex"), tex);
    const name = engine.split(/[\\/]/).pop();
    if (name === "tectonic") await run(engine, ["report.tex"], dir);
    else if (name === "latexmk") await run(engine, ["-pdf", "-interaction=nonstopmode", "-halt-on-error", "report.tex"], dir);
    else {
      // longtable settles its column widths on the second pass.
      for (let i = 0; i < 2; i++) await run(engine, ["-interaction=nonstopmode", "-halt-on-error", "report.tex"], dir);
    }
    return readFileSync(join(dir, "report.pdf"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
