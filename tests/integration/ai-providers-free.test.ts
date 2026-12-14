/** Free and other OpenAI-compatible AI services (Gemini, Groq, OpenRouter, …) join the fallback chain. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { integrationStatus, resetEnvCache } from "@/lib/env";
import { generatePlain, generateStructured, getAIProviders } from "@/lib/providers/ai";
import { AI_PROVIDER_IDS, COMPAT_PROVIDERS } from "@/lib/ai-catalog";
import { CONFIG_FIELDS } from "@/lib/services/config";

const saved = { ...process.env };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const reply = (content: string) =>
  json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });

const AI_KEYS = ["AI_PROVIDER", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AI_GATEWAY_API_KEY", "VERCEL", ...COMPAT_PROVIDERS.flatMap((p) => [p.keyVar, p.modelVar])];
beforeEach(() => {
  for (const k of AI_KEYS) delete process.env[k];
  resetEnvCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  resetEnvCache();
});

describe("OpenAI-compatible AI services", () => {
  it("a pasted Groq key alone turns AI on and picks Groq", () => {
    process.env.GROQ_API_KEY = "gsk_test";
    resetEnvCache();
    expect(getAIProviders().map((p) => p.name)).toEqual(["groq"]);
    expect(getAIProviders()[0].model).toBe("openai/gpt-oss-120b");
    expect(integrationStatus().ai).toBe(true);
  });

  it("orders the chosen service first and falls back through every other service with a key", () => {
    Object.assign(process.env, { AI_PROVIDER: "openrouter", ANTHROPIC_API_KEY: "a", GEMINI_API_KEY: "g", OPENROUTER_API_KEY: "o", GEMINI_MODEL: "gemini-custom" });
    resetEnvCache();
    const chain = getAIProviders();
    expect(chain.map((p) => p.name)).toEqual(["openrouter", "anthropic", "gemini"]);
    expect(chain.find((p) => p.name === "gemini")?.model).toBe("gemini-custom");
  });

  it("calls each service at its own address, falling back when one fails", async () => {
    Object.assign(process.env, { AI_PROVIDER: "gemini", GEMINI_API_KEY: "g-bad", GROQ_API_KEY: "gsk" });
    resetEnvCache();
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/openai/")) return json({ error: { message: "API key not valid" } }, 400);
      if (url.startsWith("https://api.groq.com/openai/v1/")) return reply('<think>planning</think>{"title":"From Groq"}');
      throw new Error(`unexpected ${url}`);
    });
    const { data, provider } = await generateStructured(z.object({ title: z.string() }), { system: "s", prompt: "p", shapeHint: '{"title":string}' });
    expect(provider).toBe("groq");
    expect(data.title).toBe("From Groq");
    expect(calls[0]).toContain("generativelanguage.googleapis.com");
  });

  it("strips <think> blocks from plain answers", async () => {
    process.env.OPENROUTER_API_KEY = "or";
    resetEnvCache();
    vi.stubGlobal("fetch", async () => reply("<think>hmm</think>Hello there"));
    const res = await generatePlain({ system: "s", prompt: "p" });
    expect(JSON.stringify(res)).toContain("Hello there");
    expect(JSON.stringify(res)).not.toContain("hmm");
  });

  it("every service can be set from the owner console", () => {
    const keys = CONFIG_FIELDS.map((f) => f.key);
    for (const p of COMPAT_PROVIDERS) expect(keys).toEqual(expect.arrayContaining([p.keyVar, p.modelVar]));
    expect(CONFIG_FIELDS.find((f) => f.key === "AI_PROVIDER")?.options).toEqual([...AI_PROVIDER_IDS, "none"]);
    expect(CONFIG_FIELDS.filter((f) => COMPAT_PROVIDERS.some((p) => p.keyVar === f.key)).every((f) => f.secret)).toBe(true);
  });
});

describe("AI provider health", () => {
  afterEach(async () => {
    const { enableAIHealthForTests } = await import("@/lib/providers/ai/health");
    const { serviceDb, schema } = await import("@/lib/db/client");
    const { eq } = await import("drizzle-orm");
    await serviceDb().delete(schema.appSettings).where(eq(schema.appSettings.key, "ai_provider_health"));
    enableAIHealthForTests(false);
  });

  it("skips a provider with a lasting failure until it's fixed, but not one that is only rate limited", async () => {
    const { enableAIHealthForTests, clearAIHealth } = await import("@/lib/providers/ai/health");
    const { getWorkingAIProviders } = await import("@/lib/providers/ai");
    enableAIHealthForTests(true);
    Object.assign(process.env, { AI_PROVIDER: "gemini", GEMINI_API_KEY: "bad", GROQ_API_KEY: "busy", OPENROUTER_API_KEY: "ok" });
    resetEnvCache();
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url.includes("googleapis")) return json({ error: { message: "API key not valid. Please pass a valid API key." } }, 400);
      if (url.includes("groq")) return json({ error: { message: "Rate limit reached" } }, 429);
      return reply("hi");
    });
    await generatePlain({ system: "s", prompt: "p" });
    const { working, broken } = await getWorkingAIProviders();
    expect(broken.map((b) => b.name)).toEqual(["gemini"]);
    expect(working.map((w) => w.name)).toEqual(["groq", "openrouter"]);

    calls.length = 0;
    await generatePlain({ system: "s", prompt: "p" });
    expect(calls.some((u) => u.includes("googleapis"))).toBe(false); // broken key skipped
    expect(calls.some((u) => u.includes("groq"))).toBe(true); // rate limit is temporary

    await clearAIHealth(["gemini"]); // e.g. the owner saved a new key
    expect((await getWorkingAIProviders()).broken).toEqual([]);
  });

  it("tries a provider that recently timed out after the others, until it answers again", async () => {
    const { enableAIHealthForTests, recordAISlow, loadAIHealth, isSlow } = await import("@/lib/providers/ai/health");
    enableAIHealthForTests(true);
    Object.assign(process.env, { AI_PROVIDER: "gemini", GEMINI_API_KEY: "g", GROQ_API_KEY: "q", OPENROUTER_API_KEY: "" });
    resetEnvCache();
    await recordAISlow("gemini", "gemini-flash-latest");
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return reply("fast answer");
    });
    const res = await generatePlain({ system: "s", prompt: "p" });
    expect(res.provider).toBe("groq");
    expect(calls.some((u) => u.includes("googleapis"))).toBe(false);
    // Still listed as working: it's slow, not broken.
    const { getWorkingAIProviders } = await import("@/lib/providers/ai");
    expect((await getWorkingAIProviders()).working.map((w) => w.name)).toContain("gemini");
    expect(isSlow(await loadAIHealth(), "gemini")).toBe(true);
  });

  it("still tries every provider when all of them are marked broken", async () => {
    const { enableAIHealthForTests, recordAIHealth } = await import("@/lib/providers/ai/health");
    enableAIHealthForTests(true);
    Object.assign(process.env, { GEMINI_API_KEY: "g", GROQ_API_KEY: "q" });
    resetEnvCache();
    await recordAIHealth("gemini", false, { error: "401 bad key" });
    await recordAIHealth("groq", false, { error: "402 no credit" });
    vi.stubGlobal("fetch", async () => reply("recovered"));
    const res = await generatePlain({ system: "s", prompt: "p" });
    expect(res.text).toBe("recovered");
  });
});

describe("Gemini busy fallback", () => {
  it("asks the Lite model when the Flash model is overloaded", async () => {
    Object.assign(process.env, { AI_PROVIDER: "gemini", GEMINI_API_KEY: "g", GEMINI_MODEL: "gemini-flash-latest", GROQ_API_KEY: "", OPENROUTER_API_KEY: "" });
    resetEnvCache();
    const models: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(input instanceof Request ? await input.text() : init?.body ?? "{}"));
      models.push(body.model);
      if (body.model === "gemini-flash-latest") return json({ error: { code: 503, message: "This model is currently experiencing high demand." } }, 503);
      return reply("lite answer");
    });
    const res = await generatePlain({ system: "s", prompt: "p" });
    expect(res.text).toBe("lite answer");
    expect(models.filter((m) => m === "gemini-flash-lite-latest")).toHaveLength(1);
  });
});

describe("empty answers", () => {
  it("asks OpenRouter again, then moves on, when a model returns no text", async () => {
    Object.assign(process.env, { AI_PROVIDER: "openrouter", OPENROUTER_API_KEY: "o", GROQ_API_KEY: "q", GEMINI_API_KEY: "" });
    resetEnvCache();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      hosts.push(url.includes("openrouter") ? "openrouter" : "groq");
      return url.includes("openrouter") ? reply("<think>long thoughts with no answer") : reply("groq answer");
    });
    const res = await generatePlain({ system: "s", prompt: "p" });
    expect(res).toMatchObject({ text: "groq answer", provider: "groq" });
    expect(hosts).toEqual(["openrouter", "openrouter", "groq"]);
  });
});

describe("OpenRouter reasoning budget", () => {
  it("asks for low reasoning effort and leaves headroom for the answer", async () => {
    Object.assign(process.env, { AI_PROVIDER: "openrouter", OPENROUTER_API_KEY: "o", GROQ_API_KEY: "", GEMINI_API_KEY: "" });
    resetEnvCache();
    let body: { max_tokens?: number; reasoning?: unknown } = {};
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      body = JSON.parse(String(input instanceof Request ? await input.text() : init?.body ?? "{}"));
      return reply("answer");
    });
    await generatePlain({ system: "s", prompt: "p", maxTokens: 1000 });
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(body.max_tokens).toBe(3048);
  });
});
