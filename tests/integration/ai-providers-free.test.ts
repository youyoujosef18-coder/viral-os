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
