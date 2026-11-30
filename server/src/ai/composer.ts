/**
 * AI Composer: plain-English description → validated StepBoard workflow, using a local model.
 *
 * Generate → normalise → validate → repair loop:
 *  1. The model drafts graph JSON from a compact catalogue of step types and one example.
 *  2. `normalise` fixes what code can fix deterministically (missing ids/names/configs, bad id
 *     characters, missing trigger, handles on single-output steps) so the model's limited
 *     attention goes to real mistakes.
 *  3. The validator runs, plus composer-only checks (a draft that does nothing, code reading
 *     undeclared inputs, templates reading `input.*` with no sample input to show its shape).
 *  4. Dry run: when every step is deterministic, the draft executes on its own sample input in
 *     the sandbox, so wrong assumptions about data shape surface as real runtime errors.
 *  5. Any problem goes back to the model with the draft, up to MAX_REPAIRS rounds. Each attempt
 *     is recorded for the UI. The result gets an automatic layered layout.
 */
import { RunExecutor } from "../engine/executor.ts";
import type { ModelLane } from "../engine/lane.ts";
import type { StepRegistry } from "../engine/step-definition.ts";
import { validateGraph } from "../engine/graph.ts";
import { autoLayout } from "../engine/layout.ts";
import { analyseTemplates, fixBraces, resolveDeep } from "../engine/template.ts";
import type { Edge, EngineEvent, FrozenFile, Issue, Json, JsonObject, StepNode, WorkflowGraph } from "../engine/types.ts";
import { extractJson, MockProvider, type AiProvider } from "./provider.ts";

/**
 * The model reported that no free data source can serve the request. Building nothing and saying
 * why beats a workflow that quietly calls an unrelated API.
 */
export class UnsupportedRequestError extends Error {
  status = 422;
  /** Keeps the model's reason as the message shown to the user. */
  constructor(reason: string) {
    super(`StepBoard can't build this with free data sources: ${reason}`);
  }
}

/** Maximum repair rounds after the first draft. */
const MAX_REPAIRS = 3;

/** One generate/repair attempt, kept so the board can show how the model converged. */
export interface ComposeAttempt {
  round: number;
  errors: string[];
}

/** Composer output. */
export interface ComposeResult {
  name: string;
  description: string;
  graph: WorkflowGraph;
  attempts: ComposeAttempt[];
  issues: Issue[];
  model: string;
  /** True when the returned draft was test-run end to end on its sample input and passed. */
  tested: boolean;
}

/**
 * Keyless JSON APIs whose exact paths were checked by hand. Small models invent URLs and fetch
 * HTML web pages; giving them verified paths (and the fields that come back) fixes most of that.
 */
export const KNOWN_APIS = `- GitHub repository: GET https://api.github.com/repos/{owner}/{repo} → {full_name, description, stargazers_count, forks_count, language, open_issues_count}. Example owner/repo: nodejs/node.
- GitHub repo search: GET https://api.github.com/search/repositories?q={words}&sort=stars&per_page=5 → {items: [{full_name, description, stargazers_count}]}
- GitHub recent commits: GET https://api.github.com/repos/{owner}/{repo}/commits?per_page=5 → [{commit: {message}}]
- Stock prices (NSE symbols end in .NS, e.g. TCS.NS): GET https://query1.finance.yahoo.com/v8/finance/chart/{{ encode(symbol) }}?range=3mo&interval=1d → {chart: {result: [{meta: {regularMarketPrice, currency, longName}, indicators: {quote: [{close: [numbers or null]}]}}]}}
- Wikipedia summary: GET https://en.wikipedia.org/api/rest_v1/page/summary/{{ encode(title) }} → {title, extract}
- Weather now: GET https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}&current=temperature_2m,wind_speed_10m → {current: {temperature_2m, wind_speed_10m}}. Bengaluru is 12.97, 77.59.
- Currency rates: GET https://api.frankfurter.dev/v1/latest?base=USD&symbols=INR → {date, rates: {INR}}
- Crypto prices: GET https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum&vs_currencies=inr → {bitcoin: {inr}}
- Hacker News: GET https://hacker-news.firebaseio.com/v0/topstories.json → [ids]; GET https://hacker-news.firebaseio.com/v0/item/{id}.json → {title, url, score}
- Books: GET https://openlibrary.org/search.json?q={words}&limit=5 → {docs: [{title, author_name, first_publish_year}]}`;

/** A library file the Composer may build the workflow around. */
export interface ComposerFile {
  name: string;
  type: FrozenFile["type"];
  /** CSV: the header and first rows; others: the first 2 000 characters of text. */
  preview: string;
}

/** Characters of a file's text shown to the Composer. */
export const COMPOSER_PREVIEW_CHARS = 2_000;

/** The Composer's preview of a file's text. */
export function filePreview(type: FrozenFile["type"], text: string): string {
  return type === "csv" ? text.split(/\r?\n/).slice(0, 6).join("\n") : text.slice(0, COMPOSER_PREVIEW_CHARS);
}

/** The prompt section describing the files a workflow can read. */
function filesSection(files: ComposerFile[]): string {
  if (!files.length) return "";
  const list = files
    .map((f) => {
      const data = f.type === "csv" || f.type === "json" ? ` or {{ files.${f.name}.data }}` : "";
      return `- ${f.name} (${f.type}): read with {{ files.${f.name}.text }}${data}\n  Starts with:\n${f.preview.replace(/^/gm, "    ")}`;
    })
    .join("\n");
  return `\n\nFiles this workflow can read:\n${list}\nUse a read_file step to get structured fields out of a PDF, text or Markdown file. Its config: {"file": "<name>", "describe": "<what to get out of it>", "schema": <JSON Schema or null>}; its output is {data, file}. CSV and JSON files are already data in {{ files.<name>.data }}.`;
}

/** Builds the system prompt: rules, the step catalogue, verified APIs and an example. */
export function composerSystemPrompt(registry: StepRegistry, files: ComposerFile[] = []): string {
  const catalogue = [...registry.values()]
    .map((s) => {
      const fixed = s.type === "ai_route" ? null : s.handles({ id: "x", type: s.type, name: "", config: s.defaults(), position: { x: 0, y: 0 } });
      const handles = s.type === "ai_route" ? " Branch handles = the branch names." : fixed ? ` Branch handles: ${fixed.join(", ")}.` : "";
      return `- ${s.type}: ${s.description}${handles} Example config: ${JSON.stringify(s.defaults())}`;
    })
    .join("\n");
  return `You design workflows for StepBoard. Output ONLY JSON of this shape:
{"name": string, "description": string, "nodes": [{"id": string, "type": string, "name": string, "config": object}], "edges": [{"source": id, "target": id, "handle": string|null}]}

Rules:
- Exactly one node of type "trigger" with id "start". Every other node must be reachable from it.
- Node ids are short snake_case words (letters, digits, _), unique.
- Data flows through templates: "{{ input.x }}" is the trigger payload, "{{ steps.<id>.<field> }}" reads an upstream step's output. Only reference steps that come earlier on the path.
- Outputs: llm → {text, data, model}; http → {status, ok, headers, body}; code → whatever it returns; condition → {result}; ai_route → {branch, reason}; approval → {decision, comment}; transform → its value.
- Edges leaving condition (true/false), approval (approve/reject) or ai_route (branch names) MUST set "handle". Other edges use null.
- End with one "output" node when the workflow produces a result.
- Steps on a branch that was not taken are skipped and read as null. When a later step reads a step from only one branch, give a fallback with ??, e.g. "{{ steps.high_msg.text ?? steps.low_msg.text }}", or compute the value before branching.
- Use "code" only for logic that templates cannot express; code reads \`inputs\` and must \`return\` a value.
- Give the trigger a realistic "sampleInput" showing the exact shape of {{ input }} (e.g. lists as JSON arrays). The draft is test-run with it.
- Templates use the expression syntax only: comparisons, &&, ||, a ? b : c, and functions like len(x) and encode(x). There is no if/then.
- HTTP steps must call JSON APIs at their exact documented paths. Prefer the verified APIs below and copy their paths exactly. Never fetch a website page (github.com/..., amazon.in/..., google.com/...): pages return HTML, not data.
- sampleInput values must be real and exist today (a real repository, symbol or city), because the draft is test-run against the live API with them.
- Read only fields the API really returns (listed below). Build URLs from input fields with templates, encoding free text with encode().
- If the core data the request needs has no free JSON API (for example Amazon or Flipkart product prices), do not scrape, do not invent an API, and never substitute an unrelated API. Answer ONLY {"unsupported": "<which data is missing and why>"}.

Verified APIs (free, no key):
${KNOWN_APIS}

Step types:
${catalogue}

Example:
{"name":"Triage feedback","description":"Classify feedback and draft a reply","nodes":[{"id":"start","type":"trigger","name":"Feedback received","config":{"kind":"webhook","sampleInput":{"text":"The app crashes on login"}}},{"id":"route","type":"ai_route","name":"Classify","config":{"text":"{{ input.text }}","branches":[{"name":"bug","description":"Something is broken"},{"name":"other","description":"Anything else"}]}},{"id":"reply","type":"llm","name":"Draft reply","config":{"prompt":"Write a short apology for this bug report: {{ input.text }}"}},{"id":"result","type":"output","name":"Result","config":{"value":{"category":"{{ steps.route.branch }}","reply":"{{ steps.reply.text ?? 'No reply needed' }}"}}}],"edges":[{"source":"start","target":"route","handle":null},{"source":"route","target":"reply","handle":"bug"},{"source":"route","target":"result","handle":"other"},{"source":"reply","target":"result","handle":null}]}${filesSection(files)}`;
}

/** Trigger kinds models write for the real ones (cron is the most common slip). */
const TRIGGER_ALIASES: Record<string, string> = {
  cron: "schedule", scheduled: "schedule", timer: "schedule", interval: "schedule", daily: "schedule", time: "schedule",
  hook: "webhook", http: "webhook", api: "webhook", post: "webhook",
  file: "folder", files: "folder", watch: "folder",
  url: "page", web: "page", "page-change": "page", page_change: "page",
  error: "failure", "on-failure": "failure", on_failure: "failure",
  button: "manual", none: "manual", start: "manual",
};

/** Turns arbitrary text into a valid step id. */
function slug(text: string, fallback: string): string {
  const s = text.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "_$1");
  return s || fallback;
}

/** Finds the workflow object even when the model nests it, e.g. {"workflow": {...}}. */
function unwrap(raw: unknown): Record<string, unknown> {
  const obj = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  if (Array.isArray(obj.nodes) || Array.isArray(obj.steps)) return obj;
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object" && !Array.isArray(v) && (Array.isArray((v as Record<string, unknown>).nodes) || Array.isArray((v as Record<string, unknown>).steps))) return { ...obj, ...(v as Record<string, unknown>) };
  }
  return obj;
}

/** Reads a string field from a loosely typed object. */
function str(o: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) if (typeof o[k] === "string") return o[k] as string;
  return "";
}

/**
 * Deterministic clean-up of a model draft. Never invents business logic: it only fills
 * defaults, fixes ids (rewriting `steps.<old>` references), ensures a trigger exists, and
 * drops handles on edges whose source has a single output.
 */
export function normalise(raw: unknown, registry: StepRegistry): { name: string; description: string; graph: WorkflowGraph } {
  const obj = unwrap(raw);
  if (typeof obj.unsupported === "string" && obj.unsupported.trim() && !Array.isArray(obj.nodes)) throw new UnsupportedRequestError(obj.unsupported.trim());
  const rawNodes = (Array.isArray(obj.nodes) ? obj.nodes : Array.isArray(obj.steps) ? obj.steps : []) as Record<string, unknown>[];
  const rawEdges = (Array.isArray(obj.edges) ? obj.edges : Array.isArray(obj.connections) ? obj.connections : []) as Record<string, unknown>[];
  const rename = new Map<string, string>();
  const used = new Set<string>();

  let nodes: StepNode[] = rawNodes
    .filter((n) => n && typeof n === "object")
    .map((n, i) => {
      const type = str(n, "type");
      const def = registry.get(type);
      const original = str(n, "id") || `step_${i + 1}`;
      let id = type === "trigger" ? "start" : slug(original, `step_${i + 1}`);
      while (used.has(id)) id = `${id}_${i + 1}`;
      used.add(id);
      rename.set(original, id);
      const given = (n.config && typeof n.config === "object" ? n.config : {}) as JsonObject;
      if (type === "trigger" && typeof given.kind === "string") given.kind = TRIGGER_ALIASES[given.kind.toLowerCase()] ?? given.kind;
      const config = { ...(def?.defaults() ?? {}), ...(fixBraces(given, def?.rawKeys ?? []) as JsonObject) };
      return { id, type, name: str(n, "name", "label") || def?.label || type, config, position: { x: 0, y: 0 } };
    });

  // Rewrite references to renamed ids inside every config.
  const renames = [...rename].filter(([a, b]) => a !== b);
  if (renames.length) {
    nodes = nodes.map((n) => {
      let text = JSON.stringify(n.config);
      for (const [from, to] of renames) text = text.replace(new RegExp(`steps\\.${from.replace(/[^\w]/g, "\\$&")}\\b`, "g"), `steps.${to}`);
      return { ...n, config: JSON.parse(text) as JsonObject };
    });
  }

  if (!nodes.some((n) => n.type === "trigger")) {
    nodes.unshift({ id: "start", type: "trigger", name: "Start", config: registry.get("trigger")!.defaults(), position: { x: 0, y: 0 } });
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges: Edge[] = [];
  for (const e of rawEdges) {
    const source = rename.get(str(e, "source", "from")) ?? str(e, "source", "from");
    const target = rename.get(str(e, "target", "to")) ?? str(e, "target", "to");
    const src = byId.get(source);
    if (!src || !byId.has(target)) continue;
    const def = registry.get(src.type);
    const handles = def?.handles(src) ?? null;
    let handle: string | null = str(e, "handle", "sourceHandle", "branch") || null;
    if (!handles) handle = null;
    edges.push({ id: `e_${source}_${target}_${handle ?? "out"}`, source, target, sourceHandle: handle });
  }
  // Connect orphans (no incoming edge) to the trigger so nothing is unreachable by accident.
  const trigger = nodes.find((n) => n.type === "trigger")!;
  for (const n of nodes) {
    if (n.id !== trigger.id && !edges.some((e) => e.target === n.id)) edges.push({ id: `e_${trigger.id}_${n.id}_out`, source: trigger.id, target: n.id, sourceHandle: null });
  }
  // Models end each branch with its own Output step; one Output is allowed, so the branch ends
  // become Transforms and a single Output takes whichever branch ran (skipped ones read as null).
  const outputs = nodes.filter((n) => n.type === "output");
  if (outputs.length > 1) {
    for (const o of outputs) o.type = "transform";
    let id = "result";
    for (let i = 2; nodes.some((n) => n.id === id); i++) id = `result_${i}`;
    nodes.push({ id, type: "output", name: "Result", config: { value: `{{ ${outputs.map((o) => `steps.${o.id}`).join(" ?? ")} }}` }, position: { x: 0, y: 0 } });
    for (const o of outputs) edges.push({ id: `e_${o.id}_${id}_out`, source: o.id, target: id, sourceHandle: null });
  }
  return { name: str(obj, "name") || "Composed workflow", description: str(obj, "description"), graph: { nodes, edges } };
}

/**
 * What the repair loop asks the model to fix. Stricter than run validation: a draft that is
 * valid but does nothing, or whose code reads undeclared inputs, would still disappoint.
 */
export function composerProblems(graph: WorkflowGraph, issues: Issue[]): string[] {
  const problems = issues.filter((i) => i.level === "error" || /reads inputs\.|never run/.test(i.message)).map((i) => i.message);
  if (!graph.nodes.some((n) => n.type !== "trigger")) problems.push("The workflow only has a trigger. Add the steps that do the requested work.");
  const sample = graph.nodes.find((n) => n.type === "trigger")?.config.sampleInput;
  const readsInput = graph.nodes.some((n) => /\binput\./.test(JSON.stringify(n.config)));
  if (readsInput && (!sample || typeof sample !== "object" || !Object.keys(sample).length)) problems.push("The trigger needs a sampleInput object showing the fields the templates read from input.");
  return problems;
}

/** Step types that are safe and deterministic to execute during composition. */
const DRY_RUN_SAFE = new Set(["trigger", "transform", "code", "condition", "output"]);

/** Keeps long values (HTML pages, big JSON) from flooding the repair prompt. */
function clip(value: unknown, max = 400): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Whether a draft can be test-run without side effects: pure steps, read-only GET requests, and
 * AI steps when a model is available. Writes, approvals, delays and map fan-out are never run.
 */
export function canDryRun(graph: WorkflowGraph, withModel: boolean): boolean {
  return graph.nodes.every(
    (n) => DRY_RUN_SAFE.has(n.type) || (n.type === "http" && String(n.config.method || "GET").toUpperCase() === "GET") || (withModel && (n.type === "llm" || n.type === "ai_route")),
  );
}

/**
 * Executes a draft on its trigger's sample input when every step is side-effect free.
 * Returns the runtime error to send back to the model, or null if it ran (or was not safe to run).
 */
export async function dryRun(graph: WorkflowGraph, registry: StepRegistry, opts: { ai?: AiProvider; model?: string; files?: Record<string, FrozenFile>; timeoutMs?: number; lane?: ModelLane } = {}): Promise<string | null> {
  if (!canDryRun(graph, !!opts.ai)) return null;
  const sample = graph.nodes.find((n) => n.type === "trigger")?.config.sampleInput ?? {};
  const skipped = new Set<string>();
  const inputs = new Map<string, Json>();
  const outputs = new Map<string, Json>();
  let failedStep: string | undefined;
  /** Records what each step saw and produced, so feedback can point at the cause, not the symptom. */
  const emit = (e: EngineEvent) => {
    if (!e.nodeId) return;
    if (e.type === "step.skipped") skipped.add(e.nodeId);
    if (e.type === "step.started") inputs.set(e.nodeId, (e.data?.config ?? null) as Json);
    if (e.type === "step.completed") outputs.set(e.nodeId, (e.data?.output ?? null) as Json);
    if (e.type === "step.failed" && !e.data?.cancelled) failedStep = e.nodeId;
  };
  const outcome = await new RunExecutor({ runId: "dry-run", graph, input: sample, registry, ai: opts.ai ?? new MockProvider(), model: opts.model, emit, stepTimeoutMs: opts.timeoutMs ?? 45_000, files: opts.files,
    // With the lane, AI steps wait for the model with their timer paused, ahead of all run work.
    ...(opts.lane ? { lane: opts.lane, interactive: true, priorityBase: Number.POSITIVE_INFINITY } : {}),
  }).execute();
  // A web page where data was expected is the most common wrong path; say so before anything else.
  for (const n of graph.nodes.filter((x) => x.type === "http")) {
    const out = outputs.get(n.id) as { body?: Json; headers?: Record<string, Json> } | undefined;
    const type = String(out?.headers?.["content-type"] ?? "");
    if (out && typeof out.body === "string" && type.includes("html")) {
      return `Step '${n.id}' fetched ${clip((inputs.get(n.id) as { url?: Json } | undefined)?.url ?? n.config.url, 200)} and got an HTML web page, not JSON data. Call a JSON API at its exact path instead (see the verified APIs), or say in the description that no free API provides this.`;
    }
  }
  if (outcome.status === "failed") {
    const node = graph.nodes.find((n) => n.id === failedStep);
    if (node?.type === "http") {
      const url = (inputs.get(node.id) as { url?: Json } | undefined)?.url ?? node.config.url;
      return `Step '${node.id}' requested ${clip(url, 200)} with the sampleInput and failed: ${outcome.error}. Check the URL path against the verified APIs and use a sampleInput value that really exists (for example a real repository or symbol).`;
    }
    const seen = node?.type === "code" ? node.config.inputs : failedStep ? inputs.get(failedStep) : undefined;
    const shown = seen !== undefined ? ` With the sampleInput, its inputs resolved from ${clip(node?.config.inputs ?? null)} to ${clip(resolveDeep((seen ?? null) as Json, { input: sample, steps: Object.fromEntries(outputs) }))}.` : "";
    return `Test run with the sampleInput failed: ${outcome.error}.${shown} Fix the cause (usually a template reading the wrong field); do not add checks that hide the error.`;
  }
  // Code that quietly returns null fields on realistic input is almost always a wrong binding.
  for (const n of graph.nodes.filter((x) => x.type === "code")) {
    const out = outputs.get(n.id);
    if (out && typeof out === "object" && !Array.isArray(out)) {
      const nulls = Object.entries(out).filter(([, v]) => v === null).map(([k]) => k);
      if (nulls.length) return `Code step '${n.id}' returned null for ${nulls.join(", ")} on the sampleInput ${clip(sample)}. Its inputs template is ${clip(n.config.inputs)}; make sure each input reads the right field.`;
    }
  }
  // A run that "succeeds" with an empty result usually means a skipped output or a template
  // reading a step that was skipped; say exactly which, because vague feedback does not converge.
  const out = graph.nodes.find((n) => n.type === "output");
  if (!out) return null;
  if (skipped.has(out.id)) return `In the test run the output step '${out.id}' was skipped because none of its incoming branches were taken. Connect every branch to it.`;
  const value = out.config.value;
  if (value && typeof value === "object" && !Array.isArray(value) && outcome.output && typeof outcome.output === "object" && !Array.isArray(outcome.output)) {
    const result = outcome.output as Record<string, Json>;
    for (const [field, template] of Object.entries(value)) {
      if (result[field] !== null) continue;
      const refs = [...analyseTemplates(template).refs];
      const gone = refs.filter((r) => skipped.has(r));
      if (gone.length) {
        const other = graph.nodes.filter((n) => n.type !== "trigger" && n.type !== "output" && !refs.includes(n.id) && !skipped.has(n.id)).map((n) => n.id);
        return `Result field '${field}' reads steps.${gone[0]}, but '${gone[0]}' was skipped in the test run because its branch was not taken. Read both branches, e.g. "{{ steps.${gone[0]}.text ?? steps.${other.at(-1) ?? "other_step"}.text }}", or compute the value in one step before the branch.`;
      }
      return `Result field '${field}' was null in the test run: its template ${JSON.stringify(template)} reads a field that does not exist. Check the field names each step returns.`;
    }
  }
  if (outcome.output === null) return "Test run produced no result: the output step returned null.";
  return null;
}

/** Runs the generate/repair loop. Throws only if the model cannot be reached at all. */
export async function composeWorkflow(
  description: string,
  ai: AiProvider,
  registry: StepRegistry,
  opts: { model?: string; signal?: AbortSignal; files?: ComposerFile[]; frozen?: Record<string, FrozenFile>; lane?: ModelLane; rawAi?: AiProvider; dryRunTimeoutMs?: number } = {},
): Promise<ComposeResult> {
  const system = composerSystemPrompt(registry, opts.files ?? []);
  const fileNames = opts.files?.length ? opts.files.map((f) => f.name) : null;
  const attempts: ComposeAttempt[] = [];
  let prompt = `Design a workflow for this request:\n${description}`;
  let best: { name: string; description: string; graph: WorkflowGraph; issues: Issue[]; problems: number } | undefined;
  let model = opts.model ?? ai.defaultModel;

  for (let round = 0; round <= MAX_REPAIRS; round++) {
    const res = await ai.chat({ system, prompt, json: true, temperature: 0.1, model: opts.model, signal: opts.signal });
    model = res.model;
    let draft: ReturnType<typeof normalise>;
    try {
      draft = normalise(extractJson(res.text), registry);
    } catch (err) {
      if (err instanceof UnsupportedRequestError) throw err;
      attempts.push({ round, errors: [(err as Error).message] });
      prompt = `Your previous answer was not valid JSON (${(err as Error).message}). Answer again with only the JSON for:\n${description}`;
      continue;
    }
    if (fileNames) draft.graph.files = fileNames;
    const issues = validateGraph(draft.graph, registry, undefined, opts.frozen ? new Set(Object.keys(opts.frozen)) : undefined);
    const errors = composerProblems(draft.graph, issues);
    if (!errors.length) {
      // The test run takes the unwrapped provider plus the lane, so the executor can pause timers.
      const failure = await dryRun(draft.graph, registry, { ai: opts.lane && opts.rawAi ? opts.rawAi : ai, lane: opts.rawAi ? opts.lane : undefined, model: opts.model ?? ai.defaultModel, files: opts.frozen, timeoutMs: opts.dryRunTimeoutMs });
      if (failure) errors.push(failure);
    }
    attempts.push({ round, errors });
    // Lower score wins and ties keep the earlier draft; a draft that does nothing ranks last.
    const score = errors.length + (draft.graph.nodes.some((n) => n.type !== "trigger") ? 0 : 1000);
    if (!best || score < best.problems) best = { ...draft, issues, problems: score };
    if (!errors.length) break;
    prompt =
      `This workflow JSON has errors:\n${errors.map((e) => `- ${e}`).join("\n")}\n\n` +
      `Fix the causes and return the complete corrected JSON. Do not add guards or fallbacks that only hide an error. Request was: ${description}\n\nJSON:\n` +
      JSON.stringify({ name: draft.name, description: draft.description, nodes: draft.graph.nodes.map(({ position: _p, ...n }) => n), edges: draft.graph.edges.map((e) => ({ source: e.source, target: e.target, handle: e.sourceHandle ?? null })) });
  }
  if (!best) throw new Error("The model never produced usable JSON. Try a larger model or a simpler description.");
  const tested = best.problems === 0 && canDryRun(best.graph, true);
  return { name: best.name, description: best.description || description, graph: autoLayout(best.graph), attempts, issues: best.issues, model, tested };
}
