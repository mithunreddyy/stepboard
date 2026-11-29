# StepBoard

A local workflow board. You wire steps on a canvas (code, conditions, HTTP calls, AI prompts,
human approvals, fan-out), run them, and watch control flow through the wires. AI steps and the
workflow Composer run on open-source models on your own machine through
[Ollama](https://ollama.com), so nothing costs money. Fonts and libraries are bundled; the only
outbound requests are the ones your workflows make.

## What is different here

- **Runs you can see.** After a run, every wire is solid (control flowed), dashed (branch not
  taken) or moving (running now). A scrubber replays the run event by event.
- **Re-run from any step.** Edit a step, open an old run, and re-run from that step. Everything
  the edit can't affect is reused from the earlier run; only the edited step and what follows run
  again.
- **Unchanged steps are free.** Pure steps are cached by a hash of their resolved inputs, so a
  second run only recomputes what changed.
- **The slow chain starts first.** The scheduler learns each step's duration and, under a
  concurrency limit, starts the head of the slowest remaining chain before shorter ones.
- **Describe a workflow.** The Composer drafts a graph with a local model, checks it, test-runs
  it on its own sample input, and sends any problem back to the model before opening it.
- **Approvals survive restarts.** A run waiting for a human is rebuilt from its event journal
  when the server starts again.

## Run it

Requirements: Node 26 (built and tested on 26.12; it relies on native TypeScript type stripping
and `node:sqlite`, so Node 24 may work but is untested) and Ollama for the AI steps.

```bash
npm run setup
```

```bash
ollama pull qwen3.5:9b
```

```bash
npm run dev
```

Open http://127.0.0.1:5173. Five example workflows are loaded on first start. For a single
process serving the built board on http://127.0.0.1:4317:

```bash
npm start
```

Any other Ollama model you pull (for example `qwen3.5:4b`, which answers faster) appears in the
Run dialog's "Model for AI steps" picker. The choice applies to AI steps that don't name their
own model, including steps inside Map child runs, and is shown on the run. Without Ollama everything except AI steps and the Composer still works.

### Configuration

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` / `HOST` | `4317` / `127.0.0.1` | API and built board |
| `STEPBOARD_DB` | `./data/stepboard.db` | SQLite file |
| `STEPBOARD_AI` | `ollama` | `ollama`, `openai` (any OpenAI-compatible local server) or `mock` |
| `STEPBOARD_MODEL` | `qwen3.5:9b` | Default model for AI steps (each run can pick another) |
| `STEPBOARD_COMPOSER_MODEL` | `qwen3.5:9b` | Model for the Composer, used when installed |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama server |
| `STEPBOARD_AI_URL` | `http://127.0.0.1:8080/v1` | Base URL when `STEPBOARD_AI=openai` |
| `STEPBOARD_CONCURRENCY` | `4` | Steps running at once per run |

## Triggers

- **By hand**, from the board, with editable input.
- **Webhook**: `POST /hooks/<workflow-id>`. The body arrives as `{{ input.body }}`. Add `?wait=1`
  to get the workflow's result in the response.
- **Schedule**: a 5-field cron expression on the trigger step, evaluated in UTC. Scheduled runs
  use the trigger's sample input plus `scheduledAt`. They only fire while the server is running.

## Tests

```bash
npm test
```

```bash
npm run typecheck
```

44 server tests cover the expression language, the scheduler (diamond joins, skip cascades,
priority order, retries, timeouts, the sandbox, approvals releasing their slot, seeding), the
API (CRUD with version conflicts, approvals, crash recovery, smart fork, webhooks, map fan-out),
the Composer (repair loop, dry run, JSON repair) and cron. They use a mock model, so they need
no Ollama.

## Limits

- Single user, local only. Code steps run in `node:vm`, which is not a security boundary. Only
  run workflows you trust, and keep the server on 127.0.0.1. The API refuses state-changing
  requests from other websites' pages (Origin check), but it has no login.
- No third-party app connectors or OAuth. HTTP steps cover APIs you can call with a URL and
  headers.
- Small local models make mistakes. The Composer test-runs drafts that have no side effects and
  refuses requests no free API can serve, but review what it builds, especially drafts it could
  not test-run (it says so when it opens them).
- The board is designed for desktop. It works on a phone, but editing a large graph there is
  cramped.

## Layout

```
server/src/engine   graph algorithms, scheduler, cache, expressions (no I/O)
server/src/steps    the 11 step types
server/src/runs     run lifecycle: journal, approvals, fork, recovery
server/src/ai       model providers and the Composer
server/src/db       SQLite schema and repositories
server/src/http     router and API
web/src             the board
examples/           workflows loaded on first start
docs/               prompt, plan, design direction, architecture
```
