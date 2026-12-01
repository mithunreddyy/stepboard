<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="StepBoard" width="280">
  </picture>
</h1>

StepBoard is a workflow board that runs on your own computer. You wire steps on a canvas, run
them, and watch which paths the run took. Steps can run code, call HTTP APIs, ask an AI model,
wait for your approval, or fan out over a list.

AI steps use [Ollama](https://ollama.com) on your machine by default, so they cost nothing per
call. If your computer can't run a model, add your own API key from a hosted service.

It is built for one person per install. There are no logins, so don't put it on a public server.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/board-dark.png">
  <img src="assets/screenshots/board-light.png" alt="The Feedback triage workflow after a run. The trigger, AI router and draft reply steps are done, the approval step is waiting, and the branch that was not taken is dashed and marked skipped.">
</picture>

## Contents

- [Quick start](#quick-start)
- [Choose an AI model](#choose-an-ai-model)
- [What you can build](#what-you-can-build)
- [Running workflows](#running-workflows)
- [Triggers](#triggers)
- [Working with data](#working-with-data)
- [Example: job search](#example-job-search)
- [Your data and security](#your-data-and-security)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Limits](#limits)

## Quick start

You need Node 26. StepBoard is built and tested on 26.12. Node 24 may work but is untested.

```sh
./install.sh   # checks Node, installs dependencies, builds the board
npm start
```

Open http://127.0.0.1:4317. Ten example workflows are loaded on first start. Four of them
(Tagline, Stock score, Job score and Job application) are child workflows that others call.

One example, NIFTY 50 momentum ranking, has a weekday schedule that is switched on, so it makes
web requests by itself while StepBoard runs. Job search starts switched off.

To work on the code instead, with reload on save:

```sh
npm run setup
npm run dev    # then open http://127.0.0.1:5173
```

## Choose an AI model

AI Prompt and AI Router steps, the Composer, field drafting, Read file with a description and "Why did
this fail?" need a model. Everything else works without one.

### On your machine, with Ollama

```sh
ollama pull qwen3.5:9b
```

Any other model you pull, such as the smaller `qwen3.5:4b`, appears in the Run dialog under
"Model for AI steps". Your choice applies to AI steps that don't name a model of their own,
including steps in Map child runs, and the run records it.

### With your own API key

1. Open **Settings** in the sidebar.
2. Pick OpenRouter, Groq, Google Gemini, OpenAI or another OpenAI-compatible address.
3. Paste your key and choose **Load models**.
4. Pick a model and save. No restart is needed.

The service bills your key for what your workflows send it. The key is stored encrypted, and the
board only ever gets its last four characters back. A saved key is reused only for the address it
was saved with, and sent only over HTTPS (plain HTTP is allowed to your own machine). A key saved
here overrides the environment variables. **Remove key** goes back to them.

## What you can build

| Step | What it does |
|---|---|
| Trigger | Starts the workflow. See [Triggers](#triggers) |
| Code | Runs JavaScript |
| Transform | Builds a new value from earlier ones |
| Condition | Takes one path or the other |
| HTTP Request | Calls a URL |
| AI Prompt | Asks the model, optionally for a fixed JSON shape |
| AI Router | Lets the model choose a path |
| Read file | Pulls the fields you describe out of a file |
| Map (fan-out) | Runs another workflow once per item in a list |
| Approval | Waits for you to approve or reject |
| Delay | Waits |
| Remember | Saves a value for later runs |
| Only new items | Passes on items it hasn't seen before |
| Output | Sets the workflow's result |

Steps read each other's results with templates such as
`{{ steps.extract.data.skills | join(', ') }}`. The filters are `contains`, `default`, `first`,
`join`, `keys`, `last`, `number`, `round`, `split`, `string` and `take`. `join(...)` works as well as
`| join`, curly quotes count as quotes, and the board names the real output fields when a step
reads one that doesn't exist.

### Describe a workflow

**Describe a workflow** in the sidebar turns a plain description into a draft. The Composer checks
the draft, test-runs it on its own sample input when no step has side effects, and sends problems
back to the model before opening it. Models make mistakes, so read a draft before relying on it.

### AI output in a fixed shape

With JSON output on, an AI Prompt step can declare the shape it expects as a JSON Schema. The
board checks that later steps read fields the schema has. An answer that doesn't fit is asked for
again, up to twice, with the problems added to the prompt. Then the step fails and lists them.

Checked keywords: `type`, `properties`, `required`, `additionalProperties: false`, `items`, `enum`,
`minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum`. Others are ignored, and the
board says which.

## Running workflows

### Watch and replay

After a run, a solid wire means control flowed, a dashed wire means that path was not taken, and a
moving wire is running now. A scrubber in the run console replays the run event by event.

### Run again from one step

Edit a step, open an old run and choose **Re-run from this step**. Results the edit can't affect
are reused. Steps that always give the same answer for the same input are also cached, so an
unchanged step does not run twice.

### Order of work

StepBoard learns how long each step takes and starts the longest remaining path first. A step
whose result is cached goes before everything else.

Model calls from all runs share one queue. Runs you started (and the Composer) go before scheduled
ones, then the step on the longest remaining path, and nothing waits forever. HTTP and code steps
keep running while AI steps wait. A local model gets one request at a time by default.

### When a step fails

- Busy (429), server errors and lost connections are retried twice, honouring `Retry-After`, for
  AI steps and HTTP `GET`. Other HTTP methods are never repeated unless you set retries yourself.
- A rejected key or an unknown model is not retried. The run says what to fix, and AI Router fails
  without taking its fallback path.
- A missing secret or file stops the run before any step starts.
- When one item in a Map step fails, the step fails, the other child runs are cancelled with their
  pending approvals, and no more items start. Work already done, such as a sent request, stays
  done. With **Wait for the runs** off, child runs carry on by themselves.

**Why did this fail?** on a failed step (run console, Overview tab) sends the step's settings, error
and inputs to your model and shows the changes it suggests. Nothing changes until you apply them.
Read changes to code or addresses closely: the model has seen data that may come from outside.

### Limit AI tokens

Set **AI token limit per run** on the trigger step. Once a run and its child runs have used that
many, no new AI call starts. Calls already under way finish, so the total can pass the limit.
Calls the service doesn't measure can't be counted.

### See what a run used

A run report shows the tokens each AI step used and the total, as the service reported them. The
total includes every Map child run. The console and per-step figures count only child runs the
step saw finish, so they say "at least" when a Map stopped early. Cached and reused results count
as nothing.

Cost appears only when the service sends one (OpenRouter does, in its credits). StepBoard keeps no
price list. The Composer, Draft fields, Test this model and Why did this fail? use tokens that no
run shows, and a request cut off before answering may still be billed.

**Time and tokens** in the sidebar totals the runs still kept, by workflow and step.

### Reports

![A run report for the Hello, StepBoard example, with a summary table, the result and buttons to download PDF, LaTeX, Markdown or JSON.](assets/screenshots/report.png)

Open a finished run in the Runs panel and choose **Report**. It shows a summary, the result, each
step's status and time, the input and any errors. Download it as Markdown, JSON, LaTeX, or CSV when
the result holds a table.

For a PDF, use Print and save as PDF. If `tectonic`, `latexmk` or `pdflatex` is on your `PATH` when
the server starts, a PDF button compiles it for you. The LaTeX uses standard packages only. Characters
pdflatex can't set (Devanagari or emoji, for example) become `?` in the LaTeX file; the page and
other formats keep them.

The same files are at `GET /api/runs/<run-id>/report.<tex|md|csv|json|pdf>`.

### Tests for a workflow

**Tests** in the board menu saves a successful run's input and output. **Run all** runs those inputs
again without the cache and shows what differs. AI answers can differ even when nothing is wrong.

Tests are offered only for workflows whose steps change nothing outside. Each test run appears in
history, counts toward the runs kept and is included in Time and tokens.

### Approvals

![The Approvals page with one waiting run: a reply drafted by the AI step, the original report, a comment box and Approve and Reject buttons.](assets/screenshots/approvals.png)

A waiting run shows in **Approvals** and survives a server restart. To get a browser notification,
turn on **Approval alerts** in Settings. Alerts work only while StepBoard is open in a tab, and some
phones can only show the count in the tab title.

## Triggers

The trigger step's card says how the workflow starts and when it last checked or fired. For a
workflow that starts by itself, **Trigger switched on** in the board menu turns it off and on.

| Starts on | Details |
|---|---|
| By hand | From the board, with input you can edit |
| Webhook | `POST /hooks/<workflow-id>`. The body is `{{ input.body }}`. Add `?wait=1` to get the result in the response. Pages on other sites are refused |
| Secret webhook URL | `POST /hooks/<workflow-id>/<secret>`. Works from any site, because the URL is the password. Shown once; rotate it to get a new one |
| Schedule | See below |
| Folder | A new or changed file matching a pattern such as `*.jpg` |
| Page changed | A web page checked every N minutes, at least 5 |
| Failure handler | Another workflow's automatic run failed |

**Schedules** take a 5-field cron expression, or "every N minutes, hours, days or weeks" (1 to
1000, counted from the last run). They follow the trigger's time zone, including daylight saving: a
time skipped by the clock change doesn't run, and a time that happens twice runs once. Every N days
or weeks keeps the same local time. New schedules use the server's time zone; ones saved before
time zones existed keep UTC.

A scheduled run gets the trigger's sample input plus `scheduledAt`. It fires only while the server
runs. Turn on **Run once after missed times** to get one run, with `missed: true`, for the latest
time that came due while it was off. Without it, a missed interval counts again from the restart.

**Folder** triggers check every 5 seconds and give `{ path, name, size, modifiedAt }`. `~/` works.
Files already there when you save are skipped, a file fires once its size stops changing, and a
restart never fires a file twice.

**Page changed** records the page on the first check, then starts a run when it differs, with
`{ url, previous, current, added, removed }`. `added` and `removed` are lists of lines. **Compare
text only** ignores markup, scripts and styles. A failed check shows on the card and never counts
as a change.

**Failure handlers** run when a scheduled, folder, page or webhook run of a watched workflow fails
or is interrupted by a crash. Leave every box unchecked to watch all workflows. The input is
`{ workflowId, workflowName, runId, trigger, status, error, failedStep, startedAt, finishedAt, reportUrl }`.
Runs you start, re-runs, Map child runs and the handlers' own runs never start a handler. Each
failure is handled once, even across restarts, and stopping the server is not a failure.

## Working with data

### Files

The **Files** page holds PDF, plain text, Markdown, CSV and JSON files, up to 10 MB each. Replace a
file once and every workflow that uses it reads the new version.

- **Link a file** on a workflow's trigger step. Steps can then read `{{ files.<name>.text }}`,
  `{{ files.<name>.data }}` (CSV rows or the JSON value) and `{{ files.<name>.hash }}`. The board
  flags a step that reads an unlinked file, and a link to a file that is gone.
- **Fix extracted text.** PDFs are read on your machine. You can correct the text and save it; the
  PDF is not changed. Scanned and password-protected PDFs can't be read.
- **A run keeps its version.** It reads each file as it was when the run started. Re-running from a
  step reads the current version.
- **Rename freely.** Workflows that link a file are updated.

**Read file** pulls out what you describe, for example "my skills, years of experience, and last
three job titles with dates". **Draft fields from description** asks the model to propose the shape
once, and you can edit it. A blank description returns the text; CSV and JSON come back as data
without a model. The answer is cached until the file changes. The model reads the first 24,000
characters of a long file.

The Composer can use files too: check them in its dialog, and the new workflow is linked to them.

### Memory between runs

**Remember** saves a value under a key made of letters, digits or `_`. Set replaces it, Append adds
to a list (the last 100 by default) and Increment adds a number. Steps read it as
`{{ memory.<key> }}`, as it was when the run started. Steps that read memory are never cached, and
re-running a Remember step may append a value twice.

**Only new items** takes a list and an identity field such as `id` or `link`, and outputs
`{ new, seen, counts }`. Leave the field blank to compare whole items. Items count as handled only
when the run succeeds, so a failed run tries them again. The newest 10,000 are kept per step, as
hashes.

The inspector lists what a workflow remembers, with buttons to forget it.

### Secrets

Save tokens and passwords on the **Secrets** page and read them as `{{ secrets.github_token }}`.
Values are never sent back to the browser. Where a value would be stored or returned (history,
output, approvals, webhook replies) it is replaced with `[secret:github_token]`, and results that
contain a secret are not cached.

### Share and undo

**Export workflow** (board menu) saves a JSON file, and **Import a workflow** (sidebar) adds one.
Stored secrets are replaced by their names, but anything else typed into a step goes with the
file, so check it before sharing. Imported workflows that would start by themselves arrive
switched off. Code and HTTP steps run on your computer, so import only files you trust.

**Version history** keeps up to 50 earlier states, one from before each stretch of editing.

## Example: job search

Three examples find jobs and leave the applying to you.

1. **Job search** runs every 3 hours. It asks [freehire](https://freehire.me)'s public API for new
   postings, drops stale ones, ones that share no skill with your resume and ones it has seen, then
   scores up to 20 from 0 to 100. Any beyond 20 are not scored later; the run log says how many.
2. **Job score** scores one posting against the skills, years and titles in your resume.
3. **Job application** writes a short cover letter for each posting that scores at least
   `min_score` (70) and asks you in Approvals. The card shows the score, reasons, missing skills,
   salary if the posting has one, the letter and the link. If the letter can't be written, the card
   still appears and says so.

To use it, upload your resume on the Files page under the name `resume`, then switch Job search's
trigger on. Approving records the job under `applied` in the workflow's memory, and rejecting under
`passed`. Nothing is submitted for you, and a posting never gets a second card.

Change what it looks for in the trigger's input: `category`, `countries` (two-letter codes, comma
separated), `work_mode`, `employment_type`, `posted_within_days` and `min_score`. Valid values are
listed at `https://freehire.me/api/v1/jobs/facets`; an unknown value fails the run. Job search skips
a start while its last run is still going. freehire's API is free for personal, non-commercial use.

## Your data and security

Everything is stored in `data/` on your machine. Fonts and libraries are bundled. The only
requests StepBoard sends out are the ones your workflows make and the calls to your AI service.

### Encryption

Secret values, your AI key and webhook secrets are encrypted in the database (AES-256-GCM). The
encryption key is kept elsewhere. StepBoard uses the first of:

1. `STEPBOARD_KEY`
2. An item called `stepboard` in the macOS Keychain
3. `~/.config/stepboard/secret.key`

> **Keep that key.** Without it the secrets can't be read, and StepBoard won't start until it is
> back.

Values saved before encryption existed are encrypted on the next start. Older copies of the
database still hold them readable, so delete those once you are happy. Encryption protects a copied
database or backup, not against programs running as you.

### Backups

StepBoard copies the database and uploaded files to `data/backups/` once a day, keeping 7, and just
before an upgrade changes the database. Cached results are left out.

```sh
npm run backup               # take one now
npm run restore              # list backups
npm run restore -- <name>    # stop StepBoard first
```

A restore sets the replaced database aside; it is not deleted. Backups sit on the same disk, so copy
them somewhere else to survive losing it. Restoring on another computer also needs the key.

### What gets deleted

Shortly after starting, then hourly, StepBoard deletes runs beyond the limits in
[Configuration](#configuration), with their events, approvals and child runs. Queued, running and
waiting runs are never deleted. Child runs are kept and deleted with their parent, so a child
workflow can list more runs than the limit. Freed space is reused, so the database file stops
growing without shrinking.

### Who can reach it

By default StepBoard listens on `127.0.0.1`. It answers only to `localhost`, `127.0.0.1`, `::1` and the address
in `HOST`. This stops a web page from pointing its own name at your machine and reading your data.
Changes sent from other websites are refused too. If you reach StepBoard by another name or through
a tunnel, add the name to `STEPBOARD_ALLOWED_HOSTS`. Secret webhook URLs work under any name.

### Code steps are not a sandbox

Code steps run in `node:vm` on worker threads, one fewer than your processor cores, each limited to
256 MB. A step that passes its timeout is stopped even if it loops. **This does not protect your
computer from the code.** Run only workflows you trust.

## Configuration

Set these as environment variables.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4317` | Port for the API and the board |
| `HOST` | `127.0.0.1` | Address to listen on |
| `STEPBOARD_DB` | `./data/stepboard.db` | Database file |
| `STEPBOARD_ALLOWED_HOSTS` | none | Extra host names to answer to, comma separated |
| `STEPBOARD_KEY` | none | 32-byte encryption key, hex or base64 |
| `STEPBOARD_KEY_FILE` | `~/.config/stepboard/secret.key` | Key file to use instead of the Keychain |
| `STEPBOARD_AI` | `ollama` | `ollama`, `openai` (any OpenAI-compatible server) or `mock` |
| `STEPBOARD_MODEL` | `qwen3.5:9b` | Model for AI steps (`local-model` when `STEPBOARD_AI=openai`) |
| `STEPBOARD_COMPOSER_MODEL` | `qwen3.5:9b` | Model for the Composer, used when installed |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama server |
| `STEPBOARD_AI_URL` | `http://127.0.0.1:8080/v1` | Server address when `STEPBOARD_AI=openai` |
| `STEPBOARD_AI_KEY` | none | Key for that server |
| `STEPBOARD_MODEL_SLOTS` | `1` | Model requests at once; match `OLLAMA_NUM_PARALLEL`. A service saved in Settings has its own number |
| `STEPBOARD_CONCURRENCY` | `4` | Steps at once per run, not counting those waiting for the model |
| `STEPBOARD_KEEP_RUNS` | `200` | Newest runs kept per workflow; `0` keeps all |
| `STEPBOARD_KEEP_FAILED` | `50` | Newest failed or interrupted runs kept even past that limit |
| `STEPBOARD_CACHE_MB` | `200` | Cached results kept, least recently used dropped first; `0` is no limit |
| `STEPBOARD_KEEP_BACKUPS` | `7` | Daily backups kept; `0` turns backups off, including the one before an upgrade |

## Troubleshooting

| You see | Do this |
|---|---|
| "Port 4317 on 127.0.0.1 is already in use" | StepBoard is probably already running. Stop it, or set `PORT` |
| "No model for AI steps. Set one up" | Start Ollama, or add a key in Settings |
| "File 'resume' is not in the library" | The job examples need your resume on the Files page, named `resume` |
| "StepBoard doesn't answer to this host name" | Add the name you used to `STEPBOARD_ALLOWED_HOSTS` |
| "This database has encrypted secrets, but their key was not found" | Put the key back. Nothing was changed |
| "This page didn't load" | Check that the server is running, then reload. This also happens after an update while a tab was open |

## Development

```sh
npm run typecheck
npm test            # server tests
```

The server tests use a mock model or stand-in services, so they need no Ollama and no API key.

Browser tests check pages at 375px and 1280px for content that doesn't fit and, at phone width,
controls too small to tap. They also run through import and export, version restore, a saved
workflow test, a suggested fix and an approval alert, using a stand-in AI service.

```sh
(cd web && npx playwright-core install chromium)   # once
npm run test:e2e
```

To use a browser you already have, set `STEPBOARD_BROWSER` to its executable.

### Layout

```
server/src/engine     scheduler, graph, cache, templates, budgets
server/src/steps      the 14 step types
server/src/runs       run lifecycle, approvals, recovery, workflow tests
server/src/triggers   schedule, folder, page and failure triggers
server/src/files      the Files library and PDF reader
server/src/ai         model providers, Composer, failure explanations
server/src/db         schema, storage, backups, encryption
server/src/http       API
server/src/report     run reports
server/src/sandbox    code step workers
web/src               the board
web/e2e               browser tests
examples              workflows loaded on first start
assets                logo and screenshots for this page
```

The server has no runtime dependencies. It relies on Node's built-in TypeScript support and
`node:sqlite`.

## Limits

- One person, one machine. There are no logins and there is no Docker image.
- No third-party app connectors or OAuth. HTTP steps cover APIs you can call with a URL and headers.
- Small local models make mistakes. The Composer refuses requests no free API can serve, but review
  what it builds, especially drafts it says it could not test-run.
- The board is designed for desktop. It works on a phone, but editing a large graph there is
  cramped.
- No licence has been chosen yet.
