/**
 * StepBoard server entry point. Configuration comes from environment variables:
 *
 *   PORT                 default 4317
 *   HOST                 default 127.0.0.1 (keep it local: Code steps are not a security boundary)
 *   STEPBOARD_DB         default ./data/stepboard.db
 *   STEPBOARD_AI         ollama (default) | openai | mock
 *   STEPBOARD_MODEL      default qwen3.5:9b (AI steps; a run can pick another model)
 *   STEPBOARD_COMPOSER_MODEL  default qwen3.5:9b, used by the Composer when installed
 *   OLLAMA_URL           default http://127.0.0.1:11434
 *   STEPBOARD_AI_URL     OpenAI-compatible base URL (for STEPBOARD_AI=openai), e.g. http://127.0.0.1:8080/v1
 *   STEPBOARD_CONCURRENCY  max concurrent steps per run, default 4
 *   STEPBOARD_MODEL_SLOTS  model requests at once across all runs, default 1
 */
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { providerFromEnv } from "./ai/provider.ts";
import { createApp } from "./app.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const port = Number(process.env.PORT ?? 4317);
const host = process.env.HOST ?? "127.0.0.1";
const ai = providerFromEnv();

// Check the port before createApp: it runs crash recovery, which would mark the runs of a server
// already using this database as interrupted.
await new Promise<void>((done) => {
  const probe = createServer();
  probe.once("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EADDRINUSE") throw err;
    console.error(`Port ${port} on ${host} is already in use. StepBoard may already be running at http://${host}:${port}; stop it before starting another.`);
    process.exit(1);
  });
  probe.listen(port, host, () => probe.close(() => done()));
});

const app = createApp({
  dbPath: process.env.STEPBOARD_DB ?? join(root, "data", "stepboard.db"),
  ai,
  examplesDir: join(root, "examples"),
  staticDir: join(root, "web", "dist"),
  concurrency: Number(process.env.STEPBOARD_CONCURRENCY ?? 4),
  modelSlots: Number(process.env.STEPBOARD_MODEL_SLOTS ?? 1),
  composerModel: process.env.STEPBOARD_COMPOSER_MODEL ?? "qwen3.5:9b",
});

app.server.listen(port, host, async () => {
  const models = await ai.listModels();
  console.log(`StepBoard listening on http://${host}:${port}`);
  console.log(`AI: ${ai.name} (${ai.defaultModel}): ${models.length ? `${models.length} model(s) available` : "not reachable; AI steps will fail until it is running"}`);
  if (app.recovered.resumed.length) console.log(`Resumed ${app.recovered.resumed.length} run(s) waiting for approval`);
  if (app.recovered.interrupted.length) console.log(`Marked ${app.recovered.interrupted.length} run(s) as interrupted`);
});

/** Graceful shutdown: waiting runs stay resumable, running ones are marked interrupted. */
async function shutdown(): Promise<void> {
  console.log("Shutting down…");
  await app.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
