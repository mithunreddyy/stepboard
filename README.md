# StepBoard

A local workflow board. You wire steps on a canvas (code, conditions, HTTP calls, AI prompts,
human approvals, fan-out), run them, and watch control flow through the wires. AI steps and the
workflow Composer run on open-source models on your own machine through
[Ollama](https://ollama.com), so nothing costs money. If you can't run a model,
use your own API key instead (below). Fonts and libraries are bundled; the only outbound requests
are the ones your workflows make, including to the AI service you choose.

## What is different here

- **Runs you can see.** After a run, every wire is solid (control flowed), dashed (branch not
  taken) or moving (running now). A scrubber replays the run event by event.
- **Templates that forgive common habits.** `{{ steps.extract.data.skills | join(', ') }}` works
  like `join(...)`, curly quotes count as quotes, and the board names the real output fields when
  a step reads one that doesn't exist (`steps.fetch.result` on an HTTP step).
- **Re-run from any step.** Edit a step, open an old run, and re-run from that step. Everything
  the edit can't affect is reused from the earlier run; only the edited step and what follows run
  again.
- **Unchanged steps are free.** Pure steps are cached by a hash of their resolved inputs, so a
  second run only recomputes what changed.
- **The slow chain starts first.** The scheduler learns each step's duration and starts the head
  of the slowest remaining chain first, and a step whose result is already cached runs before
  anything else. While a run goes, it re-estimates each step's remaining work from what actually
  happened and uses that to decide which waiting AI request the model answers next.
- **One queue for the model.** Your local model answers one request at a time, so every AI step,
  in every run, waits in one shared queue instead of piling up inside Ollama. Runs you started
  (and the Composer) go before scheduled ones, the step on the longest remaining path goes next,
  and nothing waits forever. While an AI step waits, HTTP and code steps keep running.
- **Describe a workflow.** The Composer drafts a graph with a local model, checks it, test-runs
  it on its own sample input, and sends any problem back to the model before opening it.
- **Approvals survive restarts.** A run waiting for a human is rebuilt from its event journal
  when the server starts again.

## AI without Ollama

Open **Settings** in the sidebar, pick OpenRouter, Groq, Google Gemini, OpenAI or any
OpenAI-compatible address, paste your API key, choose **Load models**, then save. No restart is
needed, and everyone who installs StepBoard uses their own key. The service bills that key for
what your workflows send it.

- The key is stored encrypted in StepBoard's database (see [Secrets](#secrets)). The board never
  receives it back, only its last four characters.
- A saved key is only reused for the address it was saved with, and only sent over HTTPS (plain
  HTTP is allowed to this machine).
- A key saved in Settings overrides the environment variables below. **Remove key** goes back.

## What is kept

Shortly after starting, and then hourly, StepBoard deletes runs beyond the limits below, together
with their events, approvals and child runs. Runs that are queued, running or waiting for approval
are never deleted. Child runs (from Map and Call workflow steps) are kept and deleted with their
parent, so a child workflow can list more runs than the limit, and a run is kept while any of its
child runs is waiting. Freed space is reused, so the database file levels off rather than shrinking.

## Code steps

Code steps run on worker threads, one fewer than your processor cores, each limited to 256 MB.
A step that passes its timeout is stopped even if it is looping, without stalling anything else.
This is not a security boundary: only run workflows you trust.

## When a Map item fails

The Map step fails, the child runs still going are cancelled with their pending approvals, and no
further items start. Work a child had already done, such as a sent request, is not undone. With
**Wait for the runs** off, child runs carry on by themselves.

## What a run spent

Each run report shows the tokens its AI steps used, per step and in total, as the model service
reported them, and the run console shows the total. A report's total includes every child run (Map
and Call workflow), however the parent ended. The console and the per-step figures count only child
runs the step saw finish, so the console says "at least" when a fan-out stopped early. Cached and reused results
count as nothing.

Cost appears only when the service sends one with its answer (OpenRouter does, in its credits);
StepBoard keeps no price list. The Composer, Draft fields, Test this model and Why did this fail? also use tokens that
no run shows, and a request that is cut off before answering may still be billed.

## When a step fails

- Busy (429), server errors and lost connections are retried twice, honoring `Retry-After`, for AI
  steps and HTTP `GET`. Other HTTP methods are never repeated unless you set retries yourself.
- A rejected key or an unknown model is not retried; the run says what to fix, and AI Router fails
  instead of taking its fallback branch.
- Missing secrets or files stop a run before any step starts.

## Run it

Requirements: Node 26 (built and tested on 26.12; it relies on native TypeScript type stripping
and `node:sqlite`, so Node 24 may work but is untested) and Ollama for the AI steps.

For a first install, `./install.sh` checks Node, installs and builds; then `npm start`. Step by
step instead:

```bash
npm run setup
```

```bash
ollama pull qwen3.5:9b
```

```bash
npm run dev
```

Open http://127.0.0.1:5173. Ten example workflows are loaded on first start; four of them
(Tagline, Stock score, Job score, Job application) are child workflows that others call. For a single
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
| `STEPBOARD_KEY` | none | 32-byte key (hex or base64) that encrypts secrets |
| `STEPBOARD_KEY_FILE` | `~/.config/stepboard/secret.key` | Key file to use instead of the Keychain |
| `STEPBOARD_KEEP_BACKUPS` | `7` | Daily backups kept (0 turns backups off) |
| `STEPBOARD_ALLOWED_HOSTS` | none | Extra host names to answer to |
| `STEPBOARD_AI` | `ollama` | `ollama`, `openai` (any OpenAI-compatible local server) or `mock` |
| `STEPBOARD_MODEL` | `qwen3.5:9b` | Default model for AI steps (each run can pick another) |
| `STEPBOARD_COMPOSER_MODEL` | `qwen3.5:9b` | Model for the Composer, used when installed |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama server |
| `STEPBOARD_AI_URL` | `http://127.0.0.1:8080/v1` | Base URL when `STEPBOARD_AI=openai` |
| `STEPBOARD_CONCURRENCY` | `4` | Steps running at once per run (not counting steps waiting for the model) |
| `STEPBOARD_MODEL_SLOTS` | `1` | Model requests at once across all runs; match `OLLAMA_NUM_PARALLEL`. A service saved in Settings has its own number |
| `STEPBOARD_KEEP_RUNS` | `200` | Newest runs kept per workflow; `0` keeps all |
| `STEPBOARD_KEEP_FAILED` | `50` | The newest failed or interrupted runs, kept even when older than the limit above |
| `STEPBOARD_CACHE_MB` | `200` | Cached step results kept, least recently used dropped first; `0` is no limit |

## Triggers

The trigger step's card says how the workflow starts and when it last checked or fired.

- **By hand**, from the board, with editable input.
- **Webhook**: `POST /hooks/<workflow-id>`. The body arrives as `{{ input.body }}`. Add `?wait=1`
  to get the workflow's result in the response. Pages on other sites are refused.
- **Secret webhook URL**: create one in the trigger's inspector. `POST /hooks/<workflow-id>/<secret>`
  works from any site (bookmarklets, browser extensions, phone shortcuts), because the URL is the
  credential. The full URL is shown once; rotate it to get a new one.
- **Schedule**: a 5-field cron expression, or "every N minutes, hours, days or weeks" (1 to 1000,
  counted from the last run). Times follow the trigger's time zone, including daylight saving: a
  local time skipped by the clock change doesn't run, and a time that happens twice runs once.
  Every N days or weeks keeps the same local time. New schedules use the server's time zone;
  schedules saved before time zones existed keep UTC. Scheduled runs use the trigger's sample
  input plus `scheduledAt`. They fire while the server is running; turn on "Run once after missed
  times" to get one run, with `missed: true`, for the latest time that came due while it was off.
  Without it, an interval that was missed while the server was off counts again from the restart.
- **Folder**: a new or changed file in a folder (`~/` works) whose name matches a pattern such as
  `*.jpg`. The input is `{ path, name, size, modifiedAt }`. Files already there when you save are
  skipped, a file fires only once its size stops changing, and a restart never fires a file twice.
  The folder is checked every 5 seconds.
- **Page changed**: a URL checked every N minutes (at least 5). The first check records the page; a
  run starts when it differs, with `{ url, previous, current, added, removed }`, where `added` and
  `removed` are lists of lines. "Compare text only" ignores markup, scripts and styles. A failed
  check is shown on the card and never counts as a change.
- **Failure handler**: runs when an automatic run (schedule, folder, page or webhook) of a watched
  workflow ends failed, or interrupted by a crash. Leave every box unchecked to watch all
  workflows. The input is `{ workflowId, workflowName, runId, trigger, status, error, failedStep,
  startedAt, finishedAt, reportUrl }`. Runs you start by hand, re-runs from a step, Map child runs
  and the handlers' own runs never start a handler, and each failure is handled once, even across
  restarts. Stopping the server yourself does not count as a failure.

## Memory between runs

- **Remember** saves a value under a key (letters, digits or `_`). Set replaces it, Append adds it
  to a list (keeping the last 100 by default), Increment adds a number. Any step reads it as
  `{{ memory.<key> }}`, as it was when the run started. Steps that read memory are never cached.
  Re-running from a step runs Remember again, so Append may repeat a value.
  A secret inside a remembered value is stored and shown as `[secret:name]`; steps still read
  the real value.
- **Only new items** takes a list and an identity field (such as `id` or `link`; blank compares
  whole items) and outputs `{ new, seen, counts }`. Items count as handled only when the run
  succeeds, so a failed run retries them next time. An item without the identity field is compared
  as a whole item. The newest 10 000 identities are kept per step, stored as SHA-256 hashes.
- The inspector lists what a workflow remembers, with Forget per key, and how many items an
  Only new items step remembers, with Forget all.

## Files

The Files page in the sidebar is a library of files that any workflow can read: PDF, plain text,
Markdown, CSV and JSON, up to 10 MB each. Upload a file once (your resume, notes, a list of
companies) and every workflow that uses it reads the new version after you replace it.

- **Text you can fix.** PDFs are read on your machine by a built-in reader, and the text it found
  is shown in an editable box. Correct anything it got wrong and save; the PDF itself is not
  changed. Scanned (image-only) and password-protected PDFs can't be read. CSV files show their
  first rows as a table and JSON files their value.
- **Linking.** Open a workflow's trigger step and check the files it uses. Any step then reads
  `{{ files.<name>.text }}`, `{{ files.<name>.data }}` (the rows of a CSV, the value of a JSON
  file) or `{{ files.<name>.hash }}`. The board flags a step that reads a file the workflow doesn't
  link, and a link to a file that is no longer in the library.
- **Runs keep their version.** A run reads each file as it was when the run started, even if you
  replace or delete it while the run waits for an approval or the server restarts. The run report
  lists each file with the start of its version hash. Re-running from a step reads the current
  versions.
- **Read file step.** Choose a linked file and describe what you want from it in plain words, for
  example "my skills, years of experience, and last three job titles with dates". Draft fields
  from description asks your local model to propose the shape once; edit it if needed. Every run
  then asks for exactly those fields, checked like an AI Prompt step's schema, and asks again
  when the answer doesn't fit. A blank description returns the text; CSV and JSON files come back
  as data without a model. The answer is cached until the file changes, so a scheduled workflow
  reads an unchanged resume once. The model gets the first 24 000 characters of a long file.
- **Composer.** Describing a workflow can include files: check them in the dialog, and the model
  sees the start of each one and the new workflow is linked to them.
- Renaming a file updates the workflows that link it. Files are stored beside the database in a
  `files` folder; only text the library or a stored run still uses is kept.

## Job search

Three example workflows look for jobs for you and leave the applying to you:

- **Job search** runs every 3 hours. It asks [freehire](https://freehire.me)'s public API for the
  newest postings matching its filters, drops stale postings and ones that share no skill with
  your resume, skips postings it has already seen, and has your local model score up to 20 new
  ones from 0 to 100 (any beyond 20 in one run are not scored later; the run log says how many). Each posting scoring at least `min_score` (70) goes on to Job application.
- **Job score** scores one posting against the skills, years and titles read from your resume.
- **Job application** writes a short cover letter from your resume and the posting, then asks you
  in Approvals: the card shows the score, reasons, missing skills, salary when the posting has
  one, the letter and the link to apply. If the letter can't be written, the card still appears
  and says so. Approving records the job under `applied` in the workflow's memory (rejecting, under
  `passed`); nothing is submitted for you. A posting never gets a second card.

To use it, upload your resume on the Files page under the name `resume`, then turn Job search on.
To change what it looks for, edit the trigger's input: `category`, `countries` (two-letter codes,
comma separated), `work_mode`, `employment_type`, `posted_within_days` and `min_score`. Valid
values are listed at `https://freehire.me/api/v1/jobs/facets`; a value freehire doesn't recognise
fails the run instead of returning everything. freehire's API is free for personal,
non-commercial use. Job search's trigger is set to skip a start while a run is still going, and it
hands strong matches to Job application without waiting, so it finishes in minutes.

## Checked AI output

With JSON output on, an AI Prompt step can declare the shape it expects as a JSON Schema. Steps
that read `steps.<id>.data.<field>` are checked against the schema's fields on the board. An answer
that doesn't fit is asked again, up to twice, with the problems added to the prompt; then the step
fails with them (its retry setting still applies). Checked keywords: `type`, `properties`,
`required`, `additionalProperties: false`, `items`, `enum`, `minItems`, `maxItems`, `minLength`,
`maxLength`, `minimum`, `maximum`. Other keywords are ignored, and the board says which. Ollama
also receives the schema as its `format`, which steers the model; a model that answers
"structured output is unavailable" (qwen3.5 on some Ollama versions) gets the schema in the prompt
instead, and StepBoard remembers that for the model.

## Secrets

Store tokens and passwords on the Secrets page and read them in any step as
`{{ secrets.github_token }}`. Values are never sent back to the browser. Wherever a value would be
stored or returned (run history, run output, approvals, webhook replies), it is replaced with
`[secret:github_token]`, and results containing a secret are not cached. Secrets live in the local
SQLite file, like the rest of your data.

Secret values, the AI key and webhook secrets are encrypted there (AES-256-GCM). The key is not
kept with the data: StepBoard uses `STEPBOARD_KEY` if set, otherwise an item called `stepboard` in
the macOS Keychain, otherwise `~/.config/stepboard/secret.key`. **Keep that key**: without it the
secrets cannot be read, and StepBoard will not start until it is back. Values saved before this
are encrypted on the next start, but copies of the database made earlier still hold them
readable, so delete those once you are happy. Encryption protects a copied database or backup,
not against programs running as you.

## Backups

A copy of the database and uploaded files is saved once a day in `data/backups/` (the last 7 are
kept), and also just before an upgrade changes the database. Cached step results are left out.

```sh
npm run backup               # take one now
npm run restore              # list them
npm run restore -- <name>    # stop StepBoard first; the replaced database is set aside, not deleted
```

Backups sit on the same disk, so copy them elsewhere to survive losing it.

## Spending limit, tests and failures

- **AI token limit per run** on the trigger step stops new AI calls once a run and its child runs
  have used that many. Calls already under way finish, so the total can pass it. Calls the service
  doesn't measure can't be counted.
- **Tests** (board menu) save a successful run's input and output, then run them again without the
  cache and show what differs. Offered only for workflows whose steps change nothing outside. Each
  test run appears in history, counts toward the runs kept and is included in Time and tokens.
- **Why did this fail?** on a failed step sends its settings, error and inputs to your AI model and
  shows the suggested changes. Nothing changes until you apply them.
- **Time and tokens** totals the runs still kept, by workflow and step.
- **Approval alerts** (Settings) are browser notifications, while StepBoard is open in a tab.

## Sharing and history

**Export workflow** (board menu) saves a JSON file; **Import a workflow** (sidebar) adds one. A
stored secret typed into a step is replaced by its name, but check a file before sharing it:
anything else typed into a step goes with it. Imported schedules, webhooks and watchers arrive
switched off. **Version history** keeps up to 50 earlier states, one from before each stretch of
editing.

## Who can reach it

StepBoard answers only to `localhost`, `127.0.0.1`, `::1` and the address in `HOST`, so a web page
cannot point its own name at your machine and read from it. If you reach it by another name or
through a tunnel, list it in `STEPBOARD_ALLOWED_HOSTS` (comma separated). Secret webhook URLs
work under any name.

## Run reports

Every finished run has a report: open a run in the Runs panel and choose Report. It shows the
summary, the result laid out by its shape (text, a table for a list of records, label rows for an
object, formatted JSON for anything deeper), each step's status and time, the input, and any
errors. Download it as:

- **LaTeX** (`.tex`): standard packages only, so it compiles with pdflatex, any TeX install, or
  Overleaf.
- **Markdown** (`.md`), **JSON** (`.json`), and **CSV** (`.csv`) when the result holds a table.
- **PDF**: the page prints cleanly with Print, Save as PDF. If `tectonic`, `latexmk` or
  `pdflatex` is on your `PATH` when the server starts, a PDF button compiles the LaTeX for you.

The same files are at `GET /api/runs/<run-id>/report.<tex|md|csv|json|pdf>`. Characters outside
Latin-1 that pdflatex can't set (for example Devanagari or emoji) become `?` in the LaTeX file
only; the page and the other formats keep them.

## Tests

```bash
npm test
```

```bash
npm run typecheck
```

259 server tests cover the expression language, the scheduler (diamond joins, skip cascades,
priority order, retries, timeouts, the sandbox, approvals releasing their slot, seeding), the
API (CRUD with version conflicts, approvals, crash recovery, smart fork, webhooks, map fan-out),
the Composer (repair loop, dry run, JSON repair), cron and catch-up, the folder and page
triggers, secret webhook URLs, secret redaction, workflow memory and Only new items, failure handlers,
schema-checked AI answers, time zones and daylight saving, the PDF reader and the Files library (frozen versions, Read file, the Composer's file previews), skipping overlapping runs, Map without waiting, the model lane and live ranks, the job search workflows against a stand-in freehire, and run reports (layout by shape, LaTeX escaping, CSV quoting, downloads). They use a mock model, so they need no
Ollama.

## Limits

- Single user, local only. There is no Docker image. Code steps run in `node:vm` on worker threads, which is not a security boundary. Only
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
server/src/steps    the 14 step types
server/src/runs     run lifecycle: journal, approvals, fork, recovery
server/src/triggers trigger hub and sources: schedule, folder, page, failure
server/src/files    the Files library: PDF reader, CSV/JSON parsing, storage, field drafts
server/src/ai       model providers and the Composer
server/src/db       SQLite schema and repositories
server/src/http     router and API
web/src             the board
examples/           workflows loaded on first start
docs/               prompt, plan, design direction, architecture
```
