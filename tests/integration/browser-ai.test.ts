/**
 * On-device AI handoff: with no working server provider, a browser that can run the in-browser model
 * gets the exact prompt (428), stores its answer, repeats the request and gets a validated result.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { schema, serviceDb, withUser } from "@/lib/db/client";
import { resetEnvCache, integrationStatus } from "@/lib/env";
import { runWithBrowserAI } from "@/lib/ai-context";
import { generatePlain, generateStructured, isAIConfigured } from "@/lib/providers/ai";
import { BrowserAIRequiredError, promptKey, saveBrowserAnswer } from "@/lib/services/browser-ai";
import { runAgent } from "@/lib/services/agents";
import { createUser } from "../helpers";

const saved = process.env.AI_PROVIDER;
afterEach(() => {
  process.env.AI_PROVIDER = saved;
  resetEnvCache();
});
function noServerAI() {
  process.env.AI_PROVIDER = "none";
  resetEnvCache();
}
const asBrowser = <T>(userId: string, fn: () => Promise<T>, capable = true) => runWithBrowserAI({ userId, capable, model: "Qwen2.5-3B-Instruct-q4f16_1-MLC" }, fn);

describe("on-device AI handoff", () => {
  it("hands the prompt to a capable browser, then uses its validated answer", async () => {
    noServerAI();
    const user = await createUser();
    const schemaOut = z.object({ title: z.string() });
    const call = () => generateStructured(schemaOut, { system: "You write titles.", prompt: "Topic: home espresso. Count: 3", shapeHint: '{"title":string}' });

    const handoff = await asBrowser(user.id, call).catch((e) => e);
    expect(handoff).toBeInstanceOf(BrowserAIRequiredError);
    expect(handoff.status).toBe(428);
    expect(handoff.details).toMatchObject({ json: true, prompt: "Topic: home espresso. Count: 3" });
    expect(handoff.details.system).toContain("You write titles.");
    expect(handoff.details.maxTokens).toBeLessThanOrEqual(3000);

    await saveBrowserAnswer(user.id, handoff.details.key, '```json\n{"title":"Espresso at home, decoded"}\n```', "Qwen2.5-3B-Instruct-q4f16_1-MLC");
    const result = await asBrowser(user.id, call);
    expect(result).toEqual({ data: { title: "Espresso at home, decoded" }, provider: "on-device", model: "Qwen2.5-3B-Instruct-q4f16_1-MLC" });
  });

  it("an invalid on-device answer gets one corrected retry, also via the browser", async () => {
    noServerAI();
    const user = await createUser();
    const schemaOut = z.object({ score: z.number() });
    const call = () => generateStructured(schemaOut, { system: "Score it.", prompt: "Rate this hook", shapeHint: '{"score":number}' });
    const first = await asBrowser(user.id, call).catch((e) => e);
    await saveBrowserAnswer(user.id, first.details.key, '{"score":"high"}', null);
    const retry = await asBrowser(user.id, call).catch((e) => e);
    expect(retry).toBeInstanceOf(BrowserAIRequiredError);
    expect(retry.details.prompt).toContain("Your previous answer was invalid");
    await saveBrowserAnswer(user.id, retry.details.key, '{"score":7}', null);
    expect((await asBrowser(user.id, call)).data.score).toBe(7);
  });

  it("answers belong to the user who made them", async () => {
    noServerAI();
    const a = await createUser();
    const b = await createUser();
    const call = () => generatePlain({ system: "s", prompt: "private prompt" });
    const handoff = await asBrowser(a.id, call).catch((e) => e);
    await saveBrowserAnswer(a.id, handoff.details.key, "A's answer", null);
    expect((await asBrowser(a.id, call)).text).toBe("A's answer");
    await expect(asBrowser(b.id, call)).rejects.toBeInstanceOf(BrowserAIRequiredError);
  });

  it("timestamps inside a prompt don't break the match between rounds", () => {
    expect(promptKey("s", "Today is 2026-12-09T10:00:01Z")).toBe(promptKey("s", "Today is 2026-12-09T10:00:07Z"));
    expect(promptKey("s", "about cats")).not.toBe(promptKey("s", "about dogs"));
  });

  it("without a capable browser, the usual 'not configured' error is kept", async () => {
    noServerAI();
    const user = await createUser();
    const err = await asBrowser(user.id, () => generatePlain({ system: "s", prompt: "p" }), false).catch((e) => e);
    expect(err.status).toBe(503);
    expect(err.code).toBe("not_configured");
  });

  it("AI shows as available to a capable browser", async () => {
    noServerAI();
    const user = await createUser();
    expect(isAIConfigured()).toBe(false);
    expect(await asBrowser(user.id, async () => isAIConfigured())).toBe(true);
    expect(await asBrowser(user.id, async () => integrationStatus().ai)).toBe(true);
  });

  it("an agent run isn't left behind as 'failed' while the browser generates", async () => {
    noServerAI();
    const user = await createUser();
    const [agent] = await withUser(user.id, (tx) => tx.insert(schema.agents).values({ userId: user.id, name: "Hooks", role: "Writer", instructions: "Write hooks.", outputFormat: "markdown" }).returning());
    const first = await asBrowser(user.id, () => runAgent(user.id, agent.id, "espresso")).catch((e) => e);
    expect(first).toBeInstanceOf(BrowserAIRequiredError);
    expect(await serviceDb().select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, agent.id))).toHaveLength(0);
    await saveBrowserAnswer(user.id, first.details.key, "1. Hook one", "local");
    const run = await asBrowser(user.id, () => runAgent(user.id, agent.id, "espresso"));
    expect(run.status).toBe("succeeded");
    expect(run.output).toContain("1. Hook one");
    expect(await serviceDb().select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, agent.id))).toHaveLength(1);
  });
});
