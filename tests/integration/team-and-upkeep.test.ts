import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema, serviceDb } from "@/lib/db/client";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { setAdapterForTests } from "@/lib/providers/platforms";
import { buildTeamContext, hireTeam, runDueTeamTasks, runTeamTask, TEAM_TEMPLATES } from "@/lib/services/team";
import { claimUpkeep, runUpkeep } from "@/lib/services/upkeep";
import { createPost, queuePost } from "@/lib/services/publishing";
import { saveUpload } from "@/lib/services/media";
import { createConnection, createUser, scriptedAdapter } from "../helpers";

afterEach(() => {
  setAIProviderForTests(null);
  setAdapterForTests("youtube", null);
});

/** A test AI that answers writing prompts and reviewer prompts from separate scripts, recording every call. */
function teamAI(writes: string[], reviews: string[]) {
  const calls: GenerateParams[] = [];
  return {
    calls,
    provider: {
      name: "mock",
      model: "mock-1",
      generateText: async (p: GenerateParams) => {
        calls.push(p);
        return (p.system.includes("quality reviewer") ? reviews.shift() : writes.shift()) ?? "{}";
      },
    },
  };
}

const runsOf = (agentId: string) => serviceDb().select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, agentId));

describe("AI Team", () => {
  it("hires members from templates once, with scheduled members due later", async () => {
    const user = await createUser();
    const names = TEAM_TEMPLATES.map((t) => t.name);
    const hired = await hireTeam(user.id, names);
    expect(hired).toHaveLength(TEAM_TEMPLATES.length);
    expect(hired.every((m) => m.team && m.task && m.criteria)).toBe(true);
    expect(hired.filter((m) => m.schedule !== "manual").every((m) => m.nextRunAt && m.nextRunAt > new Date())).toBe(true);
    expect(await hireTeam(user.id, names)).toHaveLength(0); // no duplicates
  });

  it("gives the team the workspace's real accounts", async () => {
    const user = await createUser();
    await createConnection(user.id, "tiktok");
    const ctx = await buildTeamContext(user.id);
    expect(ctx).toMatch(/Connected accounts: tiktok "Test Channel"/);
    expect(ctx).toMatch(/Top performers: no synced content yet/);
  });

  it("saves a result that passes review as approved", async () => {
    const user = await createUser();
    const [m] = await hireTeam(user.id, ["Trend Scout"]);
    const ai = teamAI(["## 5 opportunities\n1. ..."], ['{"score": 8, "passed": true, "feedback": "Specific and grounded."}']);
    setAIProviderForTests(ai.provider);
    const run = await runTeamTask(user.id, m.id);
    expect(run).toMatchObject({ approved: true, score: 8, attempts: 1, review: "Specific and grounded.", provider: "mock/mock-1" });
    expect(ai.calls[0].prompt).toContain(m.task!);
    expect(ai.calls[0].prompt).toContain("Workspace data:");
  });

  it("redoes weak work once with the reviewer's feedback and keeps the better attempt", async () => {
    const user = await createUser();
    const [m] = await hireTeam(user.id, ["Script Writer"]);
    const ai = teamAI(["weak draft", "strong draft"], ['{"score": 4, "feedback": "Missing the call to action."}', '{"score": 9, "feedback": "Ready to film."}']);
    setAIProviderForTests(ai.provider);
    const run = await runTeamTask(user.id, m.id);
    expect(run).toMatchObject({ output: "strong draft", score: 9, approved: true, attempts: 2 });
    const retryPrompt = ai.calls.filter((c) => !c.system.includes("quality reviewer"))[1].prompt;
    expect(retryPrompt).toContain("Missing the call to action.");
  });

  it("keeps work the reviewer couldn't score, without approving it", async () => {
    const user = await createUser();
    const [m] = await hireTeam(user.id, ["Hook Doctor"]);
    setAIProviderForTests(teamAI(["hooks"], ["not json", "still not json"]).provider);
    const run = await runTeamTask(user.id, m.id);
    expect(run).toMatchObject({ output: "hooks", score: null, approved: false });
  });

  it("refuses to run a paused member", async () => {
    const user = await createUser();
    const [m] = await hireTeam(user.id, ["Growth Engineer"]);
    await serviceDb().update(schema.agents).set({ enabled: false }).where(eq(schema.agents.id, m.id));
    await expect(runTeamTask(user.id, m.id)).rejects.toMatchObject({ status: 409 });
  });

  it("runs due scheduled members once, advances their schedule and notifies", async () => {
    const user = await createUser();
    const [m] = await hireTeam(user.id, ["Analytics Analyst"]);
    await serviceDb().update(schema.agents).set({ nextRunAt: new Date(Date.now() - 1000) }).where(eq(schema.agents.id, m.id));
    setAIProviderForTests(teamAI(["brief"], ['{"score": 9, "feedback": "Good."}']).provider);
    expect(await runDueTeamTasks({ budgetMs: 30_000 })).toBeGreaterThanOrEqual(1);
    const [after] = await serviceDb().select().from(schema.agents).where(eq(schema.agents.id, m.id));
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000);
    const runs = await runsOf(m.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].trigger).toBe("schedule");
    const notes = await serviceDb().select().from(schema.notifications).where(eq(schema.notifications.userId, user.id));
    expect(notes.some((n) => n.title.includes("Analytics Analyst delivered"))).toBe(true);
    // Not due any more: a second pass does nothing for this member.
    await runDueTeamTasks({ budgetMs: 30_000 });
    expect(await runsOf(m.id)).toHaveLength(1);
  });
});

describe("upkeep without a worker", () => {
  it("lets only one caller run upkeep per interval", async () => {
    await serviceDb().delete(schema.appSettings).where(eq(schema.appSettings.key, "upkeep:last_run"));
    const results = await Promise.all([claimUpkeep(), claimUpkeep(), claimUpkeep()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await claimUpkeep()).toBe(false);
    expect(await claimUpkeep(0)).toBe(true);
  });

  it("publishes a queued post with no queue or worker running", async () => {
    const user = await createUser();
    const conn = await createConnection(user.id, "youtube");
    const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(2048, 1)]);
    const asset = await saveUpload(user.id, { name: "clip.mp4", type: "video/mp4", buffer: MP4 });
    const post = await createPost(user.id, { title: "Now", baseCaption: "c", mediaAssetId: asset.id, targets: [{ connectionId: conn.id, title: "Now", caption: "c", hashtags: [], privacy: "private" }] });
    const adapter = scriptedAdapter("youtube", [{ state: "published", providerPostId: "yt1", url: "https://youtu.be/yt1", uploadRef: {} }]);
    setAdapterForTests("youtube", adapter);
    await queuePost(user.id, post.id, {});
    const res = await runUpkeep({ onlyUserId: user.id });
    expect(res.posts).toBeGreaterThanOrEqual(1);
    const [t] = await serviceDb().select().from(schema.postTargets).where(eq(schema.postTargets.postId, post.id));
    expect(t.status).toBe("published");
    expect(adapter.calls).toEqual(["publish"]);
  });
});

describe("plain-text review verdicts", () => {
  it("reads the score and feedback from a reviewer that answered in plain text", async () => {
    const { parsePlainVerdict } = await import("@/lib/services/team");
    expect(parsePlainVerdict("SCORE: 8\nFEEDBACK: Specific and grounded.")).toEqual({ score: 8, feedback: "Specific and grounded." });
    expect(parsePlainVerdict("**Score:** 6/10\n**Feedback:** Needs data.")).toEqual({ score: 6, feedback: "Needs data." });
    expect(parsePlainVerdict("Looks fine to me")).toBeNull();
    expect(parsePlainVerdict("SCORE: 42")).toBeNull();
  });
});
