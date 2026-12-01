/**
 * AI providers:
 *  - `ollama`: a local Ollama server (default http://127.0.0.1:11434, model qwen3.5:9b). Free; the default.
 *  - `openai`: any OpenAI-compatible server: a hosted service with your own API key, or a local
 *    llama.cpp `llama-server`, LM Studio or vLLM.
 *  - `mock`: deterministic canned answers so tests and offline demos work without a model.
 */
import type { CallUsage } from "../engine/usage.ts";
import { isTransientStatus, retryAfterMs, StepError } from "../engine/step-error.ts";

/** A single chat request. `json` asks the model for a JSON-only answer. */
export interface ChatRequest {
  prompt: string;
  system?: string;
  model?: string;
  json?: boolean;
  /** Expected answer shape; Ollama uses it to steer generation (the step still validates). */
  schema?: Record<string, unknown>;
  temperature?: number;
  signal?: AbortSignal;
}

/** A chat answer. */
export interface ChatResponse {
  text: string;
  model: string;
  /** Wall-clock milliseconds spent waiting for the model. */
  ms: number;
  /** Tokens (and cost) as the service reported them; absent when it reported none. */
  usage?: CallUsage;
}

/** Usage from a service's figures; anything that isn't a count is treated as not reported. */
function usage(input: unknown, output: unknown, cost?: unknown): { usage?: CallUsage } {
  if (typeof input !== "number" || typeof output !== "number") return {};
  return { usage: { inputTokens: input, outputTokens: output, ...(typeof cost === "number" ? { cost } : {}) } };
}

/** What every provider implements. */
export interface AiProvider {
  readonly name: string;
  readonly defaultModel: string;
  chat(req: ChatRequest): Promise<ChatResponse>;
  /** Lists locally available models (empty if the backend is down). */
  listModels(): Promise<string[]>;
}

/** Instruction appended to prompts when a JSON answer is required (small models need the nudge). */
const JSON_NUDGE = "\n\nRespond with a single valid JSON value only. No prose, no markdown fences.";

/** Talks to Ollama's native /api/chat. Thinking is disabled for speed (`think: false`). */
export class OllamaProvider implements AiProvider {
  readonly name = "ollama";
  readonly defaultModel: string;
  private baseUrl: string;

  /** Configures the server URL and fallback model. */
  constructor(baseUrl: string, defaultModel: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.defaultModel = defaultModel;
  }

  /** Models that answered "structured output is unavailable" (some builds, e.g. qwen3.5 on Ollama 0.40). */
  private noStructuredOutput = new Set<string>();

  /** Sends one non-streaming chat request. */
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const t0 = Date.now();
    const model = req.model || this.defaultModel;
    const useFormat = !!req.schema && !this.noStructuredOutput.has(model);
    let res = await this.post(req, model, useFormat);
    if (useFormat && res.status === 501 && /structured output/i.test(res.error ?? "")) {
      // The model can't be constrained; the schema goes into the prompt and StepBoard checks the answer.
      this.noStructuredOutput.add(model);
      res = await this.post(req, model, false);
    }
    if (!res.ok) throw new StepError(res.status === 404 ? `Ollama doesn't have the model '${model}'. Run: ollama pull ${model}` : `Ollama: ${res.error}`, { status: res.status, transient: isTransientStatus(res.status), permanent: !isTransientStatus(res.status) && res.status < 500 });
    return { text: res.text, model, ms: Date.now() - t0, ...(res.usage ? { usage: res.usage } : {}) };
  }

  /** `fetch`, with a message that says how to fix an Ollama that isn't running. */
  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (err) {
      if (init.signal?.aborted) throw err;
      throw new StepError(`Ollama isn't running at ${this.baseUrl}. Start it, or add an API key in Settings.`, { transient: true });
    }
  }

  /** One /api/chat call; with `useFormat` off, a schema is described in the prompt instead. */
  private async post(req: ChatRequest, model: string, useFormat: boolean): Promise<{ ok: boolean; status: number; error?: string; text: string; usage?: CallUsage }> {
    const schemaHint = req.schema && !useFormat ? `\n\nThe JSON must match this JSON Schema:\n${JSON.stringify(req.schema)}` : "";
    const messages = [
      ...(req.system ? [{ role: "system", content: req.system }] : []),
      { role: "user", content: req.prompt + (req.json ? JSON_NUDGE : "") + schemaHint },
    ];
    const res = await this.send(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages, stream: false, think: false, ...(useFormat ? { format: req.schema } : {}), options: { temperature: req.temperature ?? 0.2 } }),
      signal: req.signal,
    });
    const body = (await res.json().catch(() => ({}))) as { message?: { content?: string }; error?: string; prompt_eval_count?: unknown; eval_count?: unknown };
    const ok = res.ok && !body.error;
    return { ok, status: res.status, ...(ok ? {} : { error: body.error ?? res.statusText }), text: body.message?.content ?? "", ...usage(body.prompt_eval_count, body.eval_count) };
  }

  /** Reads installed models from /api/tags. */
  async listModels(): Promise<string[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(2000) });
      const body = (await res.json()) as { models?: { name: string }[] };
      return (body.models ?? []).map((m) => m.name);
    } catch {
      return [];
    }
  }
}

/** Talks to any OpenAI-compatible server: a hosted service with a key, or llama.cpp, LM Studio, vLLM. */
export class OpenAICompatibleProvider implements AiProvider {
  readonly name = "openai";
  readonly defaultModel: string;
  private baseUrl: string;
  private apiKey: string;

  /** Configures endpoint, model and optional bearer key. */
  constructor(baseUrl: string, defaultModel: string, apiKey = "") {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.defaultModel = defaultModel;
    this.apiKey = apiKey;
  }

  private headers(): Record<string, string> {
    return { "content-type": "application/json", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) };
  }

  /** Turns a refused or failed request into a message that says what to do; never repeats the key. */
  private async request(path: string, init: RequestInit): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, { ...init, headers: this.headers() });
    } catch (err) {
      if (init.signal?.aborted) throw err;
      throw new StepError(`Can't reach the model server at ${this.baseUrl}. Check your connection and the address in Settings.`, { transient: true });
    }
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } } | { error?: { message?: string } }[];
    if (res.ok) return body;
    let detail = (Array.isArray(body) ? body[0] : body)?.error?.message ?? res.statusText;
    if (this.apiKey) detail = detail.split(this.apiKey).join("[key]");
    const status = res.status;
    const transient = isTransientStatus(status);
    // Gemini refuses a bad key with 400, so the wording matters as well as the status.
    if (status === 401 || status === 403 || (!transient && /api[ _-]?key/i.test(detail))) throw new StepError(`The API key was rejected (HTTP ${status}). Open Settings and check the key.`, { status, permanent: true });
    if (status === 402) throw new StepError(`The model service wants payment or has no credit left (HTTP 402): ${detail}`, { status, permanent: true });
    if (status === 404) throw new StepError(`The model service doesn't know this model or address (HTTP 404): ${detail}. Check both in Settings.`, { status, permanent: true });
    // Any other refusal of the request itself would be refused again.
    throw new StepError(`Model server (HTTP ${status}): ${detail}`, { status, transient, permanent: !transient && status >= 400 && status < 500, retryAfterMs: retryAfterMs(res.headers) });
  }

  /** Sends one chat completion request. */
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const t0 = Date.now();
    const model = req.model || this.defaultModel;
    const schemaHint = req.schema ? `\n\nThe JSON must match this JSON Schema:\n${JSON.stringify(req.schema)}` : "";
    const messages = [
      ...(req.system ? [{ role: "system", content: req.system }] : []),
      { role: "user", content: req.prompt + (req.json ? JSON_NUDGE : "") + schemaHint },
    ];
    // No temperature unless asked for, and some hosted models refuse any value but their own.
    const send = (temperature?: number) =>
      this.request("/chat/completions", { method: "POST", body: JSON.stringify({ model, messages, temperature }), signal: req.signal });
    const body = (await send(req.temperature).catch((err: StepError) => {
      if (req.temperature !== undefined && err.status === 400 && /temperature/i.test(err.message)) return send();
      throw err;
    })) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown } };
    return { text: body.choices?.[0]?.message?.content ?? "", model, ms: Date.now() - t0, ...usage(body.usage?.prompt_tokens, body.usage?.completion_tokens, body.usage?.cost) };
  }

  /** The service's model ids; throws with the reason when it can't be asked. */
  async fetchModels(signal: AbortSignal = AbortSignal.timeout(8000)): Promise<string[]> {
    const body = (await this.request("/models", { signal })) as { data?: { id: string }[] };
    // Gemini prefixes ids with "models/", which its chat endpoint doesn't need.
    return (body.data ?? []).map((m) => m.id.replace(/^models\//, ""));
  }

  /** Reads /v1/models. */
  async listModels(): Promise<string[]> {
    try {
      return await this.fetchModels();
    } catch {
      return [];
    }
  }
}

/** The provider in use, replaceable while the server runs (a key saved from the board). */
export class SwitchableProvider implements AiProvider {
  current: AiProvider;
  constructor(initial: AiProvider) {
    this.current = initial;
  }
  get name() {
    return this.current.name;
  }
  get defaultModel() {
    return this.current.defaultModel;
  }
  chat(req: ChatRequest) {
    return this.current.chat(req);
  }
  listModels() {
    return this.current.listModels();
  }
}

/**
 * Deterministic stand-in. Rules (first match wins):
 *  - a handler registered via `respondWith` whose matcher accepts the prompt;
 *  - JSON requests with a "Branches:" list → picks the branch whose name occurs in the text;
 *  - other JSON requests → `{"result": "<first 60 chars>"}`;
 *  - text requests → "[mock] " + first line of the prompt.
 */
export class MockProvider implements AiProvider {
  readonly name = "mock";
  readonly defaultModel = "mock-1";
  private handlers: { match: (prompt: string) => boolean; reply: (prompt: string) => string }[] = [];
  /** Every request received, for assertions in tests. */
  readonly calls: ChatRequest[] = [];

  /** Registers a canned reply for prompts accepted by `match`. */
  respondWith(match: (prompt: string) => boolean, reply: (prompt: string) => string): this {
    this.handlers.push({ match, reply });
    return this;
  }

  /** Returns the canned answer for a request. */
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.calls.push(req);
    // Echo the requested model the way a real server does, so tests can see which one was used.
    const model = req.model || this.defaultModel;
    const custom = this.handlers.find((h) => h.match(req.prompt));
    if (custom) return { text: custom.reply(req.prompt), model, ms: 0 };
    if (req.json) {
      const branches = /Branches:\n([\s\S]*?)\n\n/.exec(req.prompt)?.[1];
      if (branches) {
        const names = [...branches.matchAll(/^- ([\w-]+)/gm)].map((m) => m[1]!);
        const text = req.prompt.toLowerCase().split("text:").pop() ?? "";
        const pick = names.find((n) => text.includes(n.toLowerCase())) ?? names[0];
        return { text: JSON.stringify({ branch: pick, reason: "mock keyword match" }), model, ms: 0 };
      }
      return { text: JSON.stringify({ result: req.prompt.slice(0, 60) }), model, ms: 0 };
    }
    return { text: `[mock] ${req.prompt.split("\n")[0]}`, model, ms: 0 };
  }

  /** Reports one model so the board treats the mock as reachable. */
  async listModels(): Promise<string[]> {
    return [this.defaultModel];
  }
}

/**
 * Repairs the bracket structure of almost-JSON from small models, string-aware:
 *  - a `{` where an object expects a key means the model forgot to close the current object
 *    (`..."config":{...},{"id":...` inside an array), so a `}` is inserted before the comma;
 *  - a closer that does not match the open bracket gets the missing closers inserted first;
 *  - unclosed brackets at the end (truncated output) are closed, and trailing commas dropped.
 */
export function repairJson(text: string): string {
  const stack: string[] = [];
  let out = "";
  let inStr = false;
  let last = ""; // last significant character written outside strings
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      last = c;
      continue;
    }
    if (c === "{" || c === "[") {
      if (c === "{" && stack.at(-1) === "{" && last === "," && stack.at(-2) === "[") {
        out = `${out.replace(/,\s*$/, "")}},`;
        stack.pop();
      }
      stack.push(c);
    } else if (c === "}" || c === "]") {
      if (!stack.length) continue; // stray closer after the value already ended
      const want = c === "}" ? "{" : "[";
      while (stack.length && stack.at(-1) !== want) out += stack.pop() === "{" ? "}" : "]";
      stack.pop();
      out = out.replace(/,\s*$/, "");
    }
    out += c;
    if (!/\s/.test(c)) last = c;
  }
  out = out.replace(/,\s*$/, "");
  while (stack.length) out += stack.pop() === "{" ? "}" : "]";
  return out;
}

/**
 * Pulls a JSON value out of model text. Small models wrap JSON in fences, add prose, emit
 * trailing commas or drop a brace. Order: parse as-is, parse the structurally repaired text
 * from the first bracket, then scan for the first balanced {...} or [...] that parses.
 */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    /* try a repair next */
  }
  const first = cleaned.search(/[{[]/);
  if (first >= 0) {
    try {
      return JSON.parse(repairJson(cleaned.slice(first)));
    } catch {
      /* fall through to scanning */
    }
  }
  for (let start = 0; start < cleaned.length; start++) {
    const open = cleaned[start];
    if (open !== "{" && open !== "[") continue;
    let depth = 0;
    let inStr = false;
    for (let i = start; i < cleaned.length; i++) {
      const c = cleaned[i];
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          const slice = cleaned.slice(start, i + 1);
          try {
            return JSON.parse(slice);
          } catch {
            try {
              return JSON.parse(slice.replace(/,\s*([}\]])/g, "$1"));
            } catch {
              break;
            }
          }
        }
      }
    }
  }
  throw new Error("Model did not return valid JSON");
}

/** Builds the provider selected by environment variables (see README for the full list). */
export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): AiProvider {
  const kind = env.STEPBOARD_AI ?? "ollama";
  if (kind === "mock") return new MockProvider();
  if (kind === "openai") return new OpenAICompatibleProvider(env.STEPBOARD_AI_URL ?? "http://127.0.0.1:8080/v1", env.STEPBOARD_MODEL ?? "local-model", env.STEPBOARD_AI_KEY ?? "");
  return new OllamaProvider(env.OLLAMA_URL ?? "http://127.0.0.1:11434", env.STEPBOARD_MODEL ?? "qwen3.5:9b");
}
