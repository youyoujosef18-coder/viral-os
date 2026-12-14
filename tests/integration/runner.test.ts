/**
 * "Your computer" AI: the runner on the user's own computer (Claude Code or Ollama) answers prompts the
 * site queues for it, and runs scheduled AI Team tasks.
 */
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema, serviceDb } from "@/lib/db/client";
import { resetEnvCache } from "@/lib/env";
import { runWithBrowserAI } from "@/lib/ai-context";
import { generatePlain } from "@/lib/providers/ai";
import { BrowserAIRequiredError, saveBrowserAnswer } from "@/lib/services/browser-ai";
import { authenticateRunner, claimTeamTask, createRunner, finishRemoteJob, listRunners, onlineRunner, pollRunner, remoteJobStatus, revokeRunner } from "@/lib/services/runner";
import { hireTeam, runTeamTask } from "@/lib/services/team";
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
const asSite = <T>(userId: string, fn: () => Promise<T>) => runWithBrowserAI({ userId, capable: false, model: null, remote: true }, fn);
const asRunner = <T>(userId: string, fn: () => Promise<T>) => runWithBrowserAI({ userId, capable: true, model: "claude-code", runner: true }, fn);

async function connected() {
  const user = await createUser();
  const { token, runner } = await createRunner(user.id, "Test PC");
  const auth = (await authenticateRunner(token))!;
  return { user, token, runner, auth };
}

describe("connected computer (runner)", () => {
  it("tokens authenticate their user until the computer is disconnected", async () => {
    const { user, token, runner, auth } = await connected();
    expect(token.startsWith("vos_rt_")).toBe(true);
    expect(auth).toMatchObject({ userId: user.id, runnerId: runner.id });
    expect(await authenticateRunner("vos_rt_wrong")).toBeNull();
    expect(await authenticateRunner(token.slice(0, -2))).toBeNull();
    // Only the hash is stored.
    const [row] = await serviceDb().select().from(schema.aiRunners).where(eq(schema.aiRunners.id, runner.id));
    expect(row.tokenHash).not.toContain(token);
    await revokeRunner(user.id, runner.id);
    expect(await authenticateRunner(token)).toBeNull();
    expect(await listRunners(user.id)).toHaveLength(0);
  });

  it("counts as online only after polling", async () => {
    const { user, auth } = await connected();
    expect(await onlineRunner(user.id)).toBeNull();
    await pollRunner(auth, "claude-code 2.1");
    expect(await onlineRunner(user.id)).toMatchObject({ name: "Test PC", engine: "claude-code 2.1" });
    expect((await listRunners(user.id))[0].online).toBe(true);
  });

  it("queues a site prompt for the computer, which answers it; the repeated request uses the answer", async () => {
    noServerAI();
    const { user, auth } = await connected();
    await pollRunner(auth, "claude-code");
    const call = () => generatePlain({ system: "You write hooks.", prompt: "Three hooks about espresso" });

    const handoff = await asSite(user.id, call).catch((e) => e);
    expect(handoff).toBeInstanceOf(BrowserAIRequiredError);
    expect(handoff.details).toMatchObject({ via: "runner", prompt: "Three hooks about espresso" });
    expect((await remoteJobStatus(user.id, handoff.details.key)).status).toBe("pending");

    const poll = await pollRunner(auth, "claude-code");
    expect(poll.jobs).toHaveLength(1);
    expect(poll.jobs[0]).toMatchObject({ key: handoff.details.key, system: "You write hooks.", json: false });
    // Claimed prompts aren't handed out twice.
    expect((await pollRunner(auth, "claude-code")).jobs).toHaveLength(0);

    await finishRemoteJob(auth, handoff.details.key, { text: "1. Your espresso is lying to you", model: "claude-code" });
    expect((await remoteJobStatus(user.id, handoff.details.key)).status).toBe("done");
    const result = await asSite(user.id, call);
    expect(result).toEqual({ text: "1. Your espresso is lying to you", provider: "your-computer", model: "claude-code" });
  });

  it("a failed answer is reported, and asking again queues the prompt again", async () => {
    noServerAI();
    const { user, auth } = await connected();
    await pollRunner(auth, null);
    const call = () => generatePlain({ system: "s", prompt: "p" });
    const h = await asSite(user.id, call).catch((e) => e);
    await pollRunner(auth, null);
    await finishRemoteJob(auth, h.details.key, { error: "Claude Code: usage limit reached" });
    expect(await remoteJobStatus(user.id, h.details.key)).toMatchObject({ status: "failed", error: "Claude Code: usage limit reached" });
    await asSite(user.id, call).catch(() => null);
    expect((await remoteJobStatus(user.id, h.details.key)).status).toBe("pending");
  });

  it("with the computer offline, the site says so instead of queueing", async () => {
    noServerAI();
    const { user } = await connected();
    const err = await asSite(user.id, () => generatePlain({ system: "s", prompt: "p" })).catch((e) => e);
    expect(err.status).toBe(503);
    expect(err.code).toBe("runner_offline");
  });

  it("prompts and answers belong to their user", async () => {
    noServerAI();
    const a = await connected();
    const b = await connected();
    await pollRunner(a.auth, null);
    await pollRunner(b.auth, null);
    const h = await asSite(a.user.id, () => generatePlain({ system: "s", prompt: "A's private prompt" })).catch((e) => e);
    expect((await pollRunner(b.auth, null)).jobs).toHaveLength(0);
    await expect(finishRemoteJob(b.auth, h.details.key, { text: "B answers A" })).rejects.toMatchObject({ status: 404 });
    expect((await pollRunner(a.auth, null)).jobs).toHaveLength(1);
  });

  it("runs a due scheduled team task: claims it once, then answers each step itself", async () => {
    noServerAI();
    const { user, auth } = await connected();
    const [m] = await hireTeam(user.id, ["Trend Scout"]);
    await serviceDb().update(schema.agents).set({ nextRunAt: new Date(Date.now() - 1000) }).where(eq(schema.agents.id, m.id));

    expect((await pollRunner(auth, null)).team).toEqual([{ id: m.id, name: "Trend Scout" }]);
    expect(await claimTeamTask(auth, m.id)).toEqual({ claimed: true });
    expect(await claimTeamTask(auth, m.id)).toEqual({ claimed: false });
    expect((await pollRunner(auth, null)).team).toHaveLength(0);

    // Write step, then review step, each handed straight to the runner.
    const write = await asRunner(user.id, () => runTeamTask(user.id, m.id, "schedule")).catch((e) => e);
    expect(write).toBeInstanceOf(BrowserAIRequiredError);
    expect(write.details.via).toBe("browser");
    await saveBrowserAnswer(user.id, write.details.key, "## 5 opportunities\n1. Test", "computer/claude-code");
    const review = await asRunner(user.id, () => runTeamTask(user.id, m.id, "schedule")).catch((e) => e);
    expect(review.details.json).toBe(true);
    await saveBrowserAnswer(user.id, review.details.key, '{"score": 8, "passed": true, "feedback": "Good."}', "computer/claude-code");
    const run = await asRunner(user.id, () => runTeamTask(user.id, m.id, "schedule"));
    expect(run).toMatchObject({ approved: true, score: 8, trigger: "schedule", provider: "your-computer/claude-code" });
  });
});
