import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { z } from "zod";
import { env } from "../../env";
import { NotConfiguredError, ApiError } from "../../api/errors";
import { recordUsage } from "../../usage";
import { logger } from "../../logger";
import { GATEWAY_BASE_URL, gatewayCredential } from "./gateway";
import { AI_PROVIDER_IDS, COMPAT_PROVIDERS } from "../../ai-catalog";
import { brokenReason, isLastingFailure, isSlow, loadAIHealth, recordAIHealth, recordAISlow } from "./health";
import { browserAIContext } from "../../ai-context";
import { BrowserAIRequiredError, findBrowserAnswer, promptKey } from "../../services/browser-ai";
import { enqueueRemoteJob, onlineRunner } from "../../services/runner";

export type GenerateParams = {
  system: string;
  prompt: string;
  temperature?: number;
  maxTokens?: number;
  /** Use Claude when it's available: the user's connected computer (Claude Code) first, then an Anthropic key. */
  preferClaude?: boolean;
};

export interface AIProvider {
  name: string;
  model: string;
  generateText(p: GenerateParams): Promise<string>;
  /** Token counts of the most recent call, when the provider reports them. */
  lastUsage?: { inputTokens: number | null; outputTokens: number | null } | null;
}

/** One provider call may take this long before the next provider is tried (the request itself has 300 s). */
/** Longer answers get longer: 30 s plus ~30 ms per requested token, at most 2 minutes. */
const providerTimeoutMs = (maxTokens = 2048) => Math.min(120_000, 30_000 + maxTokens * 30);
function withTimeout<T>(p: Promise<T>, ms: number, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${name} didn't answer within ${Math.round(ms / 1000)} seconds`), { status: 504, timedOut: true })), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Meter one model call for the owner console's usage overview. */
async function meterCall(ai: AIProvider) {
  await recordUsage("ai_call", 1, { inputTokens: ai.lastUsage?.inputTokens ?? null, outputTokens: ai.lastUsage?.outputTokens ?? null, detail: { provider: ai.name, model: ai.model } });
}

class AnthropicProvider implements AIProvider {
  name = "anthropic";
  lastUsage: AIProvider["lastUsage"] = null;
  private client: Anthropic;
  constructor(apiKey: string, public model: string) {
    this.client = new Anthropic({ apiKey });
  }
  async generateText({ system, prompt, maxTokens = 4096 }: GenerateParams) {
    // Current Claude models manage sampling themselves; the SDK no longer accepts `temperature`.
    const msg = await this.client.messages.create({
      model: this.model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: prompt }],
    });
    this.lastUsage = { inputTokens: msg.usage?.input_tokens ?? null, outputTokens: msg.usage?.output_tokens ?? null };
    return msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  }
}

class OpenAIProvider implements AIProvider {
  name = "openai";
  lastUsage: AIProvider["lastUsage"] = null;
  private client: OpenAI;
  constructor(apiKey: string, public model: string, baseURL?: string) {
    this.client = new OpenAI({ apiKey, baseURL });
  }
  async generateText({ system, prompt, maxTokens = 4096 }: GenerateParams) {
    const res = await this.client.chat.completions.create({
      model: this.model,
      max_completion_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    });
    this.lastUsage = { inputTokens: res.usage?.prompt_tokens ?? null, outputTokens: res.usage?.completion_tokens ?? null };
    return res.choices[0]?.message?.content ?? "";
  }
}

/** Any OpenAI-compatible service from the catalog (Gemini, Groq, OpenRouter, Mistral, DeepSeek, xAI). */
const GEMINI_BUSY_FALLBACK = "gemini-flash-lite-latest";
const OPENROUTER_REASONING_HEADROOM = 2048;

class CompatProvider implements AIProvider {
  lastUsage: AIProvider["lastUsage"] = null;
  private client: OpenAI;
  constructor(public name: string, apiKey: string, public model: string, baseURL: string) {
    this.client = new OpenAI({ apiKey, baseURL, maxRetries: 1, defaultHeaders: name === "openrouter" ? { "HTTP-Referer": env().APP_URL ?? "https://viral-os-iota.vercel.app", "X-Title": "VIRAL OS" } : undefined });
  }
  async generateText({ system, prompt, maxTokens = 4096 }: GenerateParams) {
    // On OpenRouter, reasoning shares max_tokens with the answer; a thinking model that uses it all returns no
    // text. Low reasoning effort plus headroom leaves room for the answer (models without reasoning ignore it).
    const openrouter = this.name === "openrouter";
    const ask = (model: string) =>
      this.client.chat.completions.create({
        model,
        max_tokens: openrouter ? maxTokens + OPENROUTER_REASONING_HEADROOM : maxTokens,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        ...(openrouter ? { reasoning: { effort: "low" } } : {}),
      } as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming);
    let res: Awaited<ReturnType<typeof ask>>;
    try {
      res = await ask(this.model);
      // OpenRouter's free router sometimes lands on a reasoning model that spends the whole budget thinking
      // and returns no answer; asking again usually lands on another model.
      if (this.name === "openrouter" && !cleanAnswer(res.choices[0]?.message?.content)) res = await ask(this.model);
    } catch (err) {
      // Gemini's newest Flash model is often "experiencing high demand" (503); the Lite model usually answers.
      const fallback = this.name === "gemini" && (err as { status?: number }).status === 503 && this.model !== GEMINI_BUSY_FALLBACK ? GEMINI_BUSY_FALLBACK : null;
      if (!fallback) throw err;
      try {
        res = await ask(fallback);
      } catch {
        throw err; // report the original "busy" error, not the fallback's
      }
    }
    this.lastUsage = { inputTokens: res.usage?.prompt_tokens ?? null, outputTokens: res.usage?.completion_tokens ?? null };
    return cleanAnswer(res.choices[0]?.message?.content);
  }
}

/** The model's answer without "thinking" it wrapped in <think> tags (some open models do this). */
function cleanAnswer(text: string | null | undefined) {
  return (text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^[\s\S]*<\/think>/, "") // closing tag without its opening one
    .replace(/^\s*<think>[\s\S]*$/, "") // thinking that never finished: no answer
    .trim();
}

/** Vercel AI Gateway (OpenAI-compatible). The credential is read per call because the OIDC token rotates. */
class GatewayProvider implements AIProvider {
  name = "gateway";
  lastUsage: AIProvider["lastUsage"] = null;
  constructor(public model: string) {}
  async generateText({ system, prompt, maxTokens = 4096 }: GenerateParams) {
    const apiKey = gatewayCredential();
    if (!apiKey) throw new NotConfiguredError("AI provider", "AI Gateway needs AI_GATEWAY_API_KEY when running outside Vercel.");
    const client = new OpenAI({ apiKey, baseURL: GATEWAY_BASE_URL });
    const res = await client.chat.completions.create({
      model: this.model,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    });
    this.lastUsage = { inputTokens: res.usage?.prompt_tokens ?? null, outputTokens: res.usage?.completion_tokens ?? null };
    return res.choices[0]?.message?.content ?? "";
  }
}

let testProvider: AIProvider | null = null;
/** Tests inject a deterministic provider. Never available in production. */
export function setAIProviderForTests(p: AIProvider | null) {
  testProvider = p;
}

export const AI_SETUP =
  "Add a free Gemini, Groq or OpenRouter key in the owner console (Keys & integrations → AI), turn on On-device AI in Settings → Integrations (free, Chrome or Edge on a computer), or add a working Anthropic, OpenAI or AI Gateway key.";

const PROVIDER_ORDER = AI_PROVIDER_IDS;

/**
 * Every configured provider, the chosen one (AI_PROVIDER) first. Tasks fall back to the next one when a
 * provider fails (bad or revoked key, no credit, unknown model, outage), so one broken key doesn't block
 * every AI feature. AI_PROVIDER=none turns AI off entirely.
 */
export function getAIProviders(): AIProvider[] {
  const e = env();
  if (testProvider && e.NODE_ENV === "test") return [testProvider];
  if (e.AI_PROVIDER === "none" || e.AI_PROVIDER === "mock") return [];
  const make: Record<(typeof PROVIDER_ORDER)[number], () => AIProvider | null> = {
    anthropic: () => (e.ANTHROPIC_API_KEY ? new AnthropicProvider(e.ANTHROPIC_API_KEY, e.ANTHROPIC_MODEL) : null),
    openai: () => (e.OPENAI_API_KEY ? new OpenAIProvider(e.OPENAI_API_KEY, e.OPENAI_MODEL, e.OPENAI_BASE_URL) : null),
    gateway: () => (e.AI_GATEWAY_API_KEY || process.env.VERCEL ? new GatewayProvider(e.AI_GATEWAY_MODEL) : null),
    ...Object.fromEntries(
      COMPAT_PROVIDERS.map((p) => [p.id, () => (e[p.keyVar] ? new CompatProvider(p.id, e[p.keyVar]!, e[p.modelVar] || p.defaultModel, p.baseURL) : null)]),
    ),
  } as Record<(typeof PROVIDER_ORDER)[number], () => AIProvider | null>;
  const order = [e.AI_PROVIDER, ...PROVIDER_ORDER.filter((p) => p !== e.AI_PROVIDER)] as (typeof PROVIDER_ORDER)[number][];
  if (!PROVIDER_ORDER.includes(order[0])) order.shift();
  return order.map((p) => make[p]()).filter((p): p is AIProvider => p !== null);
}

export function getAIProvider(): AIProvider {
  const first = getAIProviders()[0];
  if (!first) throw new NotConfiguredError("AI provider", AI_SETUP);
  return first;
}

/**
 * Providers with a recent lasting failure (bad key, no credit…) are skipped while another provider may
 * work; when every provider is marked broken they are all tried, so a fixed key is noticed again.
 */
async function orderByHealth(providers: AIProvider[]): Promise<AIProvider[]> {
  const health = await loadAIHealth();
  const working = providers.filter((p) => !brokenReason(health, p.name));
  const list = working.length ? working : providers;
  // Providers that recently timed out go last, so one hanging provider doesn't stall every request.
  return [...list.filter((p) => !isSlow(health, p.name)), ...list.filter((p) => isSlow(health, p.name))];
}

/** Configured providers without a recent lasting failure, and the broken ones with why. */
export async function getWorkingAIProviders() {
  const health = await loadAIHealth();
  const all = getAIProviders();
  return {
    working: all.filter((p) => !brokenReason(health, p.name)),
    broken: all.filter((p) => brokenReason(health, p.name)).map((p) => ({ name: p.name, model: p.model, reason: tidyProviderError(brokenReason(health, p.name)!) })),
  };
}

/** "401 Incorrect API key…": the status once, and the provider's own message instead of a JSON dump. */
function describeProviderError(err: unknown) {
  const status = (err as { status?: number }).status;
  return tidyProviderError(`${status ? `${status} ` : ""}${(err as Error)?.message ?? err}`);
}

/** Also applied to reasons saved before this cleanup, e.g. `400 400 {"error":{"message":"…"}}` → `400 …`. */
export function tidyProviderError(text: string) {
  let msg = text.replace(/^(\d{3}) \1 /, "$1 ");
  const json = msg.indexOf("{");
  if (json !== -1) {
    try {
      const parsed = JSON.parse(msg.slice(json)) as { error?: { message?: string } | string; message?: string };
      const inner = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message;
      if (inner) msg = `${msg.slice(0, json)}${inner}`;
    } catch {
      // not JSON after all: keep the text
    }
  }
  return msg.slice(0, 300);
}

/**
 * Runs one model call, moving to the next configured provider if a provider fails. When none can answer
 * and the caller's browser runs the on-device model, the prompt is handed to the browser (428) and the
 * answer it stores is used when the browser repeats the request.
 */
async function callWithFallback(providers: AIProvider[], p: GenerateParams, opts: { json: boolean }): Promise<{ text: string; ai: AIProvider }> {
  if (p.preferClaude) {
    const browser = browserAIContext();
    // From the browser with the user's computer online: its Claude Code answers before any cloud model.
    if (browser?.remote && !browser.runner && (await onlineRunner(browser.userId))) {
      const key = promptKey(p.system, p.prompt);
      const answer = await findBrowserAnswer(browser.userId, key);
      if (answer) {
        const ai = browserProvider(answer.model, answer.text);
        await meterCall(ai);
        return { text: answer.text, ai };
      }
      // Claude on the user's computer can write long answers (a full team review), so it gets more room.
      const request = { key, system: p.system, prompt: p.prompt, maxTokens: Math.min(p.maxTokens ?? 2048, 8000), json: opts.json };
      await enqueueRemoteJob(browser.userId, request);
      throw new BrowserAIRequiredError(request, "runner");
    }
    providers = [...providers.filter((x) => x.name === "anthropic"), ...providers.filter((x) => x.name !== "anthropic")];
  }
  const failures: string[] = [];
  let lastStatus: number | undefined;
  for (const ai of await orderByHealth(providers)) {
    try {
      const text = await withTimeout(ai.generateText(p), providerTimeoutMs(p.maxTokens), ai.name);
      // An empty answer is a failure: try the next provider instead of handing "" to the caller.
      if (!text.trim()) throw Object.assign(new Error(`${ai.name} returned an empty answer`), { status: 502 });
      await meterCall(ai);
      await recordAIHealth(ai.name, true, { model: ai.model });
      if (failures.length) logger.warn("AI provider fallback used", { used: ai.name, failed: failures });
      return { text, ai };
    } catch (err) {
      if (err instanceof NotConfiguredError) continue;
      lastStatus = (err as { status?: number }).status;
      failures.push(`${ai.name} (${ai.model}): ${describeProviderError(err)}`);
      logger.error("AI provider call failed", { provider: ai.name, model: ai.model, error: describeProviderError(err) });
      if (isLastingFailure(err)) await recordAIHealth(ai.name, false, { error: describeProviderError(err), model: ai.model });
      else if ((err as { timedOut?: boolean }).timedOut) await recordAISlow(ai.name, ai.model);
    }
  }

  const browser = browserAIContext();
  if (browser && (browser.capable || browser.remote)) {
    const key = promptKey(p.system, p.prompt);
    const request = { key, system: p.system, prompt: p.prompt, maxTokens: Math.min(p.maxTokens ?? 2048, BROWSER_MAX_TOKENS), json: opts.json };
    const answer = await findBrowserAnswer(browser.userId, key);
    if (answer) {
      const ai = browserProvider(answer.model, answer.text);
      await meterCall(ai);
      return { text: answer.text, ai };
    }
    // The connected computer asking for itself: hand it the prompt directly.
    if (browser.runner) throw new BrowserAIRequiredError(request);
    // The user's computer is online: queue the prompt for it and let the browser wait for the answer.
    // It comes before the in-browser model because it usually runs a much stronger one (Claude, or a GPU model).
    if (browser.remote && (await onlineRunner(browser.userId))) {
      await enqueueRemoteJob(browser.userId, request);
      throw new BrowserAIRequiredError(request, "runner");
    }
    if (browser.capable) throw new BrowserAIRequiredError(request);
    if (!failures.length) throw new ApiError(503, "Your computer isn't answering. Start the VIRAL OS runner on it (AI Team → Your computer), or add an AI key in the owner console.", "runner_offline");
  }

  if (!failures.length) throw new NotConfiguredError("AI provider", AI_SETUP);
  const rateLimited = failures.length === 1 && lastStatus === 429;
  if (rateLimited) throw new ApiError(429, `AI provider error: ${failures.join(" | ")}`, "ai_provider_error");
  throw new ApiError(502, `No AI provider could answer. ${AI_SETUP} Details: ${failures.join(" | ")}`, "ai_provider_error");
}

/** Owner console check: a tiny request to every configured provider, reporting the exact result. */
export async function testAIProviders() {
  const providers = getAIProviders();
  return Promise.all(
    providers.map(async (ai, i) => {
      const started = Date.now();
      try {
        const text = await Promise.race([
          ai.generateText({ system: "You are a connectivity check.", prompt: "Reply with the single word OK.", maxTokens: 64 }),
          new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error("No answer within 30 seconds"), { timedOut: true })), 30_000)),
        ]);
        await recordAIHealth(ai.name, true, { model: ai.model });
        return { provider: ai.name, model: ai.model, primary: i === 0, ok: true, ms: Date.now() - started, reply: text.trim().slice(0, 40), error: null };
      } catch (err) {
        if (isLastingFailure(err)) await recordAIHealth(ai.name, false, { error: describeProviderError(err), model: ai.model });
        else if ((err as { timedOut?: boolean }).timedOut) await recordAISlow(ai.name, ai.model);
        return { provider: ai.name, model: ai.model, primary: i === 0, ok: false, ms: Date.now() - started, reply: null, error: describeProviderError(err) };
      }
    }),
  );
}

/** True when a server-side provider is set up, or the caller's browser or connected computer can answer. */
export function isAIConfigured() {
  const b = browserAIContext();
  return getAIProviders().length > 0 || !!b?.capable || !!b?.remote;
}

/** The on-device model's output, presented like any other provider. */
const BROWSER_MAX_TOKENS = 3000;
function browserProvider(model: string | null, text: string): AIProvider {
  // Answers from the user's connected computer are stored as "computer/<engine>".
  if (model?.startsWith(COMPUTER_PREFIX)) return { name: "your-computer", model: model.slice(COMPUTER_PREFIX.length) || "runner", lastUsage: null, generateText: async () => text };
  return { name: "on-device", model: model ?? "browser model", lastUsage: null, generateText: async () => text };
}
export const COMPUTER_PREFIX = "computer/";

/** Extract the first JSON object/array from model output (tolerates code fences). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.search(/[[{]/);
  if (start === -1) throw new Error("No JSON found in model output");
  const open = candidate[start];
  const close = open === "{" ? "}" : "]";
  const end = candidate.lastIndexOf(close);
  return JSON.parse(candidate.slice(start, end + 1));
}

const HONESTY_RULES = `
Rules you must follow:
- Never invent statistics, search volumes, view counts, or claims about real accounts. If a number is not provided in the input, express it qualitatively or as a clearly labeled estimate.
- Scores you produce are AI assessments/estimates, not measured data.
- Produce original content. Never reproduce or closely paraphrase a specific creator's script, title, or copyrighted text.
- Do not recommend deceptive, misleading or clickbait-that-lies tactics.
- Respond ONLY with valid JSON matching the requested shape. No prose outside JSON.`;

/** Generate JSON validated by a Zod schema; retries once with the validation error as feedback. */
export async function generateStructured<S extends z.ZodType>(
  schema: S,
  p: GenerateParams & { shapeHint: string },
): Promise<{ data: z.infer<S>; provider: string; model: string }> {
  let providers = getAIProviders();
  const system = `${p.system}\n${HONESTY_RULES}\nJSON shape:\n${p.shapeHint}`;
  let lastError = "";
  let ai: AIProvider | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt = attempt === 0 ? p.prompt : `${p.prompt}\n\nYour previous answer was invalid: ${lastError}\nReturn corrected JSON only.`;
    const res = await callWithFallback(providers, { ...p, system, prompt }, { json: true });
    const text = res.text;
    ai = res.ai;
    // The retry goes to the provider that answered. An on-device answer is a stored result, not a provider
    // that can be asked again, so that retry is handed back to the browser.
    if (ai.name !== "on-device") providers = [ai, ...providers.filter((x) => x !== ai)];
    try {
      const parsed = schema.safeParse(extractJson(text));
      if (parsed.success) return { data: parsed.data, provider: ai.name, model: ai.model };
      lastError = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    } catch (err) {
      lastError = (err as Error).message;
    }
  }
  throw new ApiError(502, `The AI response could not be validated (${lastError}). Please try again.`, "ai_invalid_output");
}

export async function generatePlain(p: GenerateParams) {
  const { text, ai } = await callWithFallback(getAIProviders(), p, { json: false });
  return { text, provider: ai.name, model: ai.model };
}
