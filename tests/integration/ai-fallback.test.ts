/**
 * One broken AI key must not block AI features: tasks fall back to the next configured provider,
 * and the owner's "Test AI providers" reports each provider's exact result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { resetEnvCache } from "@/lib/env";
import { generatePlain, generateStructured, getAIProviders, testAIProviders } from "@/lib/providers/ai";

const saved = { ...process.env };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const openaiReply = (content: string) =>
  json({ id: "c1", object: "chat.completion", created: 1, model: "gpt-5-mini", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });

beforeEach(() => {
  Object.assign(process.env, { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-bad", OPENAI_API_KEY: "sk-openai-good" });
  delete process.env.VERCEL;
  delete process.env.AI_GATEWAY_API_KEY;
  resetEnvCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  resetEnvCache();
});

function stubProviders(anthropic: () => Response, openai: () => Response) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url.includes("anthropic.com")) return anthropic();
    if (url.includes("openai.com")) return openai();
    throw new Error(`unexpected ${url}`);
  });
  return calls;
}

describe("AI provider fallback", () => {
  it("orders providers with the chosen one first", () => {
    expect(getAIProviders().map((p) => p.name)).toEqual(["anthropic", "openai"]);
    process.env.AI_PROVIDER = "openai";
    resetEnvCache();
    expect(getAIProviders().map((p) => p.name)).toEqual(["openai", "anthropic"]);
  });

  it("a rejected Anthropic key falls back to OpenAI instead of failing the task", async () => {
    const calls = stubProviders(() => json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401), () => openaiReply('{"title":"Fallback worked"}'));
    const { data, provider } = await generateStructured(z.object({ title: z.string() }), { system: "s", prompt: "p", shapeHint: '{"title":string}' });
    expect(data.title).toBe("Fallback worked");
    expect(provider).toBe("openai");
    expect(calls.some((u) => u.includes("anthropic.com"))).toBe(true);
  });

  it("when every provider fails, the error names each one and why", async () => {
    stubProviders(() => json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401), () => json({ error: { message: "You exceeded your current quota", type: "insufficient_quota" } }, 429));
    const err = await generatePlain({ system: "s", prompt: "p" }).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).toMatch(/anthropic .*401.*invalid x-api-key/);
    expect(err.message).toMatch(/openai .*429.*quota/);
  });

  it("the owner test reports each provider's exact result", async () => {
    stubProviders(() => json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401), () => openaiReply("OK"));
    const results = await testAIProviders();
    expect(results).toEqual([
      expect.objectContaining({ provider: "anthropic", primary: true, ok: false, error: expect.stringMatching(/401.*invalid x-api-key/) }),
      expect.objectContaining({ provider: "openai", primary: false, ok: true, reply: "OK", error: null }),
    ]);
  });

  it("AI_PROVIDER=none turns AI off even with keys present", () => {
    process.env.AI_PROVIDER = "none";
    resetEnvCache();
    expect(getAIProviders()).toEqual([]);
  });
});
