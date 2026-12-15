/**
 * The CEO (Claude) that manages the AI Team: daily reviews, XP and levels, upgrades the user approves,
 * directives every member follows, and Claude-first routing to the user's connected computer.
 */
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema, serviceDb } from "@/lib/db/client";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { runWithBrowserAI } from "@/lib/ai-context";
import { BrowserAIRequiredError } from "@/lib/services/browser-ai";
import { createRunner, authenticateRunner, pollRunner, finishRemoteJob } from "@/lib/services/runner";
import { buildTeamContext, hireTeam } from "@/lib/services/team";
import { applyUpgrades, ceoOffice, dismissUpgrades, levelForXp, levelInfo, runCeoReview, runDueCeoReviews, undoUpgrade, updateCeoSettings, workXp, xpForLevel, type CeoItem } from "@/lib/services/ceo";
import { createUser } from "../helpers";

afterEach(() => setAIProviderForTests(null));

function mockAI(answer: (p: GenerateParams) => string) {
  const calls: GenerateParams[] = [];
  setAIProviderForTests({ name: "mock", model: "m1", generateText: async (p) => (calls.push(p), answer(p)) });
  return calls;
}

async function teamWithWork() {
  const user = await createUser();
  await hireTeam(user.id, ["Publishing Manager", "Clip Producer"]);
  const members = await serviceDb().select().from(schema.agents).where(and(eq(schema.agents.userId, user.id), eq(schema.agents.team, true)));
  const pub = members.find((m) => m.name === "Publishing Manager")!;
  const clip = members.find((m) => m.name === "Clip Producer")!;
  const earlier = new Date(Date.now() - 30 * 60_000);
  await serviceDb().insert(schema.agentRuns).values([
    { userId: user.id, agentId: pub.id, input: "t", output: "Queue looks healthy: 3 posts scheduled…", status: "succeeded", score: 9, approved: true, review: "Clear and specific.", createdAt: earlier },
    { userId: user.id, agentId: pub.id, input: "t", output: "…", status: "succeeded", score: 8, approved: true, review: "Good.", createdAt: earlier },
    { userId: user.id, agentId: clip.id, input: "t", output: "Some clips", status: "succeeded", score: 4, approved: false, review: "Didn't name the strongest clips or give next steps.", createdAt: earlier },
  ]);
  return { user, pub, clip };
}

const PUB = { grade: "A", review: "Two excellent queue reviews (9 and 8).", strengths: "Specific", improve: "Add posting times", upgrade: null };
const CLIP = { grade: "C", review: "One run, scored 4: no ranking of clips.", strengths: "", improve: "Rank clips by score", upgrade: { instructions: "You run Clip Studio. Always rank ready clips by score and name the top three with why.", task: null, criteria: "Names the top 3 ready clips with scores; 3 next steps; uses only given data.", minScore: 8 }, why: "Its reviews fail because they never rank clips." };
const SUMMARY = { summary: "Publishing is strong; Clip Studio reviews are too vague.", priorities: "Turn the best rendered clips into scheduled TikTok posts." };

/** The whole team in one answer (Claude on the user's computer). */
const verdict = (pub: string, clip: string) => JSON.stringify({ ...SUMMARY, members: [{ id: pub, ...PUB }, { id: clip, ...CLIP }] });

/** Server models: one call per member, then the summary. */
const perCall = (pub: string, clip: string) => (p: GenerateParams) =>
  p.prompt.includes("Review this one team member") ? JSON.stringify(p.prompt.includes(`id=${pub}`) ? PUB : p.prompt.includes(`id=${clip}`) ? CLIP : { grade: "B", review: "ok", strengths: "", improve: "", upgrade: null }) : JSON.stringify(SUMMARY);

describe("levels", () => {
  it("follow 100·(level−1)² XP", () => {
    expect([xpForLevel(1), xpForLevel(2), xpForLevel(3), xpForLevel(10)]).toEqual([0, 100, 400, 8100]);
    expect([levelForXp(0), levelForXp(99), levelForXp(100), levelForXp(399), levelForXp(400), levelForXp(1_000_000)]).toEqual([1, 1, 2, 2, 3, 50]);
    expect(levelInfo(250)).toMatchObject({ level: 2, title: "Junior", levelStartXp: 100, nextLevelXp: 400, progress: 50 });
    expect(workXp([{ status: "succeeded", score: 9, approved: true }, { status: "succeeded", score: 4, approved: false }, { status: "failed", score: null, approved: false }])).toBe(100);
  });
});

describe("CEO review", () => {
  it("grades every member, awards XP and levels, sets priorities, and proposes upgrades it doesn't apply on its own", async () => {
    const { user, pub, clip } = await teamWithWork();
    const calls = mockAI(perCall(pub.id, clip.id));
    const review = await runCeoReview(user.id);
    expect(calls[0].system).toMatch(/You are Claude, the CEO/);
    // One short call per member who worked, then the summary; members without work cost no call.
    expect(calls).toHaveLength(3);
    expect(calls.some((c) => c.prompt.includes("score 4/10") && c.prompt.includes("Didn't name the strongest clips"))).toBe(true);
    expect(calls[2].prompt).toContain("Your grades for each member this period");
    expect(review.status).toBe("proposed");
    expect(review.provider).toBe("mock/m1");
    const items = review.items as CeoItem[];
    const p = items.find((i) => i.agentId === pub.id)!;
    const c = items.find((i) => i.agentId === clip.id)!;
    // Publishing: 90 + 80 for approved work + 50 for an A = 220 XP → level 2.
    expect(p).toMatchObject({ grade: "A", runs: 2, approved: 2, avgScore: 8.5, xpAwarded: 220, levelBefore: 1, levelAfter: 2, upgradeStatus: "none" });
    // Clips: 10 for a reviewed miss + 10 for a C.
    expect(c).toMatchObject({ grade: "C", xpAwarded: 20, levelAfter: 1, upgradeStatus: "proposed" });
    expect(c.previous?.instructions).toBe(clip.instructions);
    const [after] = await serviceDb().select().from(schema.agents).where(eq(schema.agents.id, pub.id));
    expect(after).toMatchObject({ xp: 220, level: 2 });
    // Not applied yet.
    const [clipNow] = await serviceDb().select().from(schema.agents).where(eq(schema.agents.id, clip.id));
    expect(clipNow.instructions).toBe(clip.instructions);
    // Every member now works toward the priorities.
    expect(await buildTeamContext(user.id)).toContain("Turn the best rendered clips into scheduled TikTok posts.");
    const office = await ceoOffice(user.id);
    expect(office.members[0]).toMatchObject({ name: "Publishing Manager", level: 2, title: "Junior" });
    const notes = await serviceDb().select().from(schema.notifications).where(eq(schema.notifications.userId, user.id));
    expect(notes.some((n) => /CEO review: 1 A/.test(n.title) && /level up/.test(n.title))).toBe(true);
  });

  it("applies an upgrade on approval and can undo it", async () => {
    const { user, pub, clip } = await teamWithWork();
    mockAI(perCall(pub.id, clip.id));
    const review = await runCeoReview(user.id);
    // Pressing the button again right away returns the same review.
    expect((await runCeoReview(user.id)).id).toBe(review.id);
    const applied = await applyUpgrades(user.id, review.id, clip.id);
    expect(applied.status).toBe("applied");
    let [row] = await serviceDb().select().from(schema.agents).where(eq(schema.agents.id, clip.id));
    expect(row).toMatchObject({ instructions: expect.stringContaining("rank ready clips by score"), criteria: expect.stringContaining("top 3"), minScore: 8, task: clip.task });
    await undoUpgrade(user.id, review.id, clip.id);
    [row] = await serviceDb().select().from(schema.agents).where(eq(schema.agents.id, clip.id));
    expect(row).toMatchObject({ instructions: clip.instructions, criteria: clip.criteria, minScore: clip.minScore });
    await expect(undoUpgrade(user.id, review.id, clip.id)).rejects.toMatchObject({ status: 409 });
    // Another user can't touch it.
    const other = await createUser();
    await expect(applyUpgrades(other.id, review.id)).rejects.toMatchObject({ status: 404 });
  });

  it("dismisses upgrades, applies them itself with auto-apply, and follows the user's directives", async () => {
    const { user, pub, clip } = await teamWithWork();
    mockAI(perCall(pub.id, clip.id));
    const first = await runCeoReview(user.id);
    expect((await dismissUpgrades(user.id, first.id)).status).toBe("dismissed");

    await updateCeoSettings(user.id, { autoApply: true, directives: "Grow TikTok first. Post in French and Arabic." });
    await serviceDb().update(schema.ceoState).set({ lastReviewAt: new Date(Date.now() - 3 * 60_000) }).where(eq(schema.ceoState.userId, user.id));
    // New work since the first review.
    await serviceDb().insert(schema.agentRuns).values({ userId: user.id, agentId: clip.id, input: "t", output: "Clips again", status: "succeeded", score: 5, approved: false, review: "Still no ranking." });
    expect(await buildTeamContext(user.id)).toContain("Directives from the creator (always follow): Grow TikTok first.");
    const calls = mockAI(perCall(pub.id, clip.id));
    const second = await runCeoReview(user.id);
    expect(calls[0].prompt).toContain("Grow TikTok first");
    expect(second.status).toBe("applied");
    const [row] = await serviceDb().select().from(schema.agents).where(eq(schema.agents.id, clip.id));
    expect(row.minScore).toBe(8);
    // The second review only counts work since the first one.
    expect((second.items as CeoItem[]).find((i) => i.agentId === pub.id)).toMatchObject({ runs: 0, grade: "D", xpAwarded: 0 });
    expect((second.items as CeoItem[]).find((i) => i.agentId === clip.id)!.runs).toBe(1);
  });

  it("runs once a day for users whose CEO is on, one review at a time, and not when it's off", async () => {
    const { user, pub, clip } = await teamWithWork();
    mockAI(perCall(pub.id, clip.id));
    await updateCeoSettings(user.id, {});
    expect(await runDueCeoReviews({ budgetMs: 60_000, max: 50 })).toBeGreaterThanOrEqual(1);
    const reviews = await serviceDb().select().from(schema.ceoReviews).where(eq(schema.ceoReviews.userId, user.id));
    expect(reviews.map((r) => r.trigger)).toEqual(["daily"]);
    // Already reviewed today: not due again.
    await runDueCeoReviews({ budgetMs: 60_000, max: 50 });
    expect(await serviceDb().select().from(schema.ceoReviews).where(eq(schema.ceoReviews.userId, user.id))).toHaveLength(1);
    // A review in progress blocks a second one.
    await serviceDb().update(schema.ceoState).set({ lastReviewAt: new Date(Date.now() - 3 * 60_000) }).where(eq(schema.ceoState.userId, user.id));
    await serviceDb().update(schema.ceoState).set({ lockedAt: new Date() }).where(eq(schema.ceoState.userId, user.id));
    await expect(runCeoReview(user.id)).rejects.toMatchObject({ status: 409 });
    await serviceDb().update(schema.ceoState).set({ lockedAt: null }).where(eq(schema.ceoState.userId, user.id));
    await updateCeoSettings(user.id, { enabled: false });
    await expect(runCeoReview(user.id)).rejects.toMatchObject({ status: 409 });
    expect(await buildTeamContext(user.id)).not.toContain("Company direction");
  });

  it("grades a member from the scores when no model can review them, and says so", async () => {
    const { user, pub, clip } = await teamWithWork();
    const answer = perCall(pub.id, clip.id);
    mockAI((p) => {
      if (p.prompt.includes(`id=${clip.id}`)) throw Object.assign(new Error("upstream 500"), { status: 500 });
      return answer(p);
    });
    const review = await runCeoReview(user.id);
    const c = (review.items as CeoItem[]).find((i) => i.agentId === clip.id)!;
    expect(c).toMatchObject({ grade: "D", upgradeStatus: "none", review: expect.stringMatching(/Graded from scores only/) });
    expect((review.items as CeoItem[]).find((i) => i.agentId === pub.id)!.grade).toBe("A");
    // When nothing can answer at all, nothing is saved and the user is told how to fix it.
    const other = await teamWithWork();
    mockAI(() => {
      throw Object.assign(new Error("down"), { status: 500 });
    });
    await expect(runCeoReview(other.user.id)).rejects.toThrow(/Connect your computer/);
    expect(await serviceDb().select().from(schema.ceoReviews).where(eq(schema.ceoReviews.userId, other.user.id))).toHaveLength(0);
  });

  it("needs a team", async () => {
    const user = await createUser();
    mockAI(() => "{}");
    await expect(runCeoReview(user.id)).rejects.toMatchObject({ status: 409 });
  });

  it("asks Claude on the user's computer first when started from the browser", async () => {
    const { user, pub, clip } = await teamWithWork();
    const cloud = mockAI(perCall(pub.id, clip.id));
    const { token } = await createRunner(user.id, "Joe's PC");
    const auth = (await authenticateRunner(token))!;
    await pollRunner(auth, "claude-code 2.1");
    const asSite = <T,>(fn: () => Promise<T>) => runWithBrowserAI({ userId: user.id, capable: false, model: null, remote: true }, fn);

    const handoff = await asSite(() => runCeoReview(user.id)).catch((e) => e);
    expect(handoff).toBeInstanceOf(BrowserAIRequiredError);
    expect(handoff.details).toMatchObject({ via: "runner" });
    expect(cloud).toHaveLength(0); // the cloud model wasn't asked, though it works
    const jobs = (await pollRunner(auth, "claude-code 2.1")).jobs;
    expect(jobs[0].system).toMatch(/You are Claude, the CEO/);
    expect(jobs[0].maxTokens).toBe(6000);
    await finishRemoteJob(auth, jobs[0].key, { text: verdict(pub.id, clip.id), model: "claude-code" });
    // The browser repeats the request; the CEO's answer comes from the computer.
    const review = await asSite(() => runCeoReview(user.id));
    expect(review.provider).toBe("your-computer/claude-code");
    expect(cloud).toHaveLength(0);
  });
});
