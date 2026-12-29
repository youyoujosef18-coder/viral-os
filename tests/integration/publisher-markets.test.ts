/**
 * Target markets (USA / France) in the Publishing Manager chat and its bulk schedules.
 */
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import { schema, serviceDb } from "@/lib/db/client";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { approvePlan, chat, type PlanAction } from "@/lib/services/publisher";
import { getJob, stepJob } from "@/lib/services/publisher-bulk";
import { listPosts } from "@/lib/services/publishing";
import { saveUpload } from "@/lib/services/media";
import { nextMarketSlots } from "@/lib/markets";
import { createConnection, createUser } from "../helpers";

afterEach(() => setAIProviderForTests(null));

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(2048, 1)]);

function scriptedAI(answers: (string | ((p: GenerateParams) => string))[]) {
  const calls: GenerateParams[] = [];
  setAIProviderForTests({
    name: "mock",
    model: "mock-1",
    generateText: async (p) => {
      calls.push(p);
      const a = answers.shift() ?? "{}";
      return typeof a === "function" ? a(p) : a;
    },
  });
  return calls;
}

async function setup(country: "us" | "fr" | null) {
  const user = await createUser();
  const tt = await createConnection(user.id, "tiktok");
  // Generic account defaults must not be added to a market post.
  await serviceDb()
    .update(schema.platformConnections)
    .set({ settings: { posting: { ...(country ? { market: country } : {}), defaultHashtags: ["fyp", "viral"] } } })
    .where(eq(schema.platformConnections.id, tt.id));
  const video = await saveUpload(user.id, { name: "quiz-01.mp4", type: "video/mp4", buffer: MP4 });
  return { user, tt, video };
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe("Publishing Manager: single posts for a market", () => {
  it("sees each account's country, picks the best French time, and schedules a French post", async () => {
    const { user, tt, video } = await setup("fr");
    const calls = scriptedAI([
      JSON.stringify({
        reply: "Je programme ton quiz pour la France au meilleur moment.",
        actions: [{ type: "schedule_post", title: "Quiz culture G : les capitales", caption: "Combien auras-tu ?", hashtags: ["quiz", "culturegenerale", "capitales"], mediaId: video.id, accountIds: [tt.id], when: "best", privacy: "PUBLIC_TO_EVERYONE", market: "fr" }],
      }),
    ]);
    const msg = await chat(user.id, { message: "programme mon dernier quiz pour la France", timezone: "Africa/Lagos" });
    expect(calls[0].prompt).toContain(`id=${tt.id} | tiktok`);
    expect(calls[0].prompt).toContain("registered in France");
    expect(calls[0].system).toMatch(/Target markets \(USA = "us", France = "fr"\)/);
    const [a] = msg.plan as Extract<PlanAction, { type: "schedule_post" | "save_draft" }>[];
    const expected = nextMarketSlots("fr", new Date(), 1)[0];
    expect(a).toMatchObject({ type: "schedule_post", market: "fr", when: expected.at, accounts: [{ id: tt.id, market: "fr" }] });
    expect(a.whenLabel).toMatch(/in France\)$/);

    await approvePlan(user.id, msg.id);
    const [post] = await listPosts(user.id, {});
    expect(post).toMatchObject({ market: "fr", timezone: "Europe/Paris", status: "scheduled" });
    expect(post.scheduledAt!.toISOString()).toBe(expected.at);
    expect(post.targets[0].hashtags).toEqual(["quiz", "culturegenerale", "capitales"]); // no #fyp #viral defaults
  });

  it("refuses an account from the other country, trims hashtags, and needs a country for 'best'", async () => {
    const { user, tt, video } = await setup("us");
    scriptedAI([
      JSON.stringify({
        reply: "ok",
        actions: [
          { type: "schedule_post", title: "Quiz FR", caption: "c", hashtags: [], mediaId: video.id, accountIds: [tt.id], when: "best", market: "fr" },
          { type: "schedule_post", title: "US quiz", caption: "c", hashtags: ["a", "b", "c", "d", "e", "f", "g"], mediaId: video.id, accountIds: [tt.id], when: "best", market: "us" },
          { type: "schedule_post", title: "No country", caption: "c", hashtags: [], mediaId: video.id, accountIds: [tt.id], when: "best" },
        ],
      }),
    ]);
    const msg = await chat(user.id, { message: "x", timezone: "UTC" });
    const plan = msg.plan as Extract<PlanAction, { type: "schedule_post" | "save_draft" }>[];
    expect(plan.map((p) => p.title)).toEqual(["US quiz"]);
    expect(plan[0].hashtags).toEqual(["a", "b", "c", "d", "e"]);
    expect(msg.content).toMatch(/registered in USA, so it can't carry "Quiz FR" for France/);
    expect(msg.content).toMatch(/kept the first 5 hashtags of "US quiz"/);
    expect(msg.content).toMatch(/say which country/);
  });

  it("two 'best' posts in one plan get different slots", async () => {
    const { user, tt, video } = await setup("fr");
    const other = await saveUpload(user.id, { name: "quiz-02.mp4", type: "video/mp4", buffer: Buffer.concat([MP4, Buffer.from("2")]) });
    scriptedAI([
      JSON.stringify({
        reply: "ok",
        actions: [
          { type: "schedule_post", title: "Quiz géographie", caption: "Teste-toi", hashtags: ["quiz"], mediaId: video.id, accountIds: [tt.id], when: "best", market: "fr" },
          { type: "schedule_post", title: "Quiz histoire", caption: "Les rois de France", hashtags: ["quiz"], mediaId: other.id, accountIds: [tt.id], when: "best", market: "fr" },
        ],
      }),
    ]);
    const msg = await chat(user.id, { message: "x", timezone: "UTC" });
    const plan = msg.plan as Extract<PlanAction, { type: "schedule_post" | "save_draft" }>[];
    expect(plan).toHaveLength(2);
    expect(plan[0].when).not.toBe(plan[1].when);
  });
});

describe("Publishing Manager: bulk schedules for a market", () => {
  async function library(userId: string, n: number, folder: string) {
    for (let i = 0; i < n; i++) await saveUpload(userId, { name: `q-${String(i + 1).padStart(2, "0")}.mp4`, type: "video/mp4", buffer: Buffer.concat([MP4, Buffer.from(`b${i}`)]) }, { folder });
  }

  it("uses France's peak times, writes in French with 5 hashtags at most, and marks every post for France", async () => {
    const { user, tt } = await setup("fr");
    await library(user.id, 9, "Quiz");
    const writer = (p: GenerateParams) => {
      const ns = [...p.prompt.matchAll(/n=(\d+)/g)].map((m) => Number(m[1]));
      return JSON.stringify({ posts: ns.map((n) => ({ n, title: `Quiz ${String.fromCharCode(96 + n)}`, caption: `Question ${String.fromCharCode(96 + n)} : combien auras-tu ?`, hashtags: ["quiz", "culturegenerale", "testculture", "geographie", "histoire", "drapeaux", "capitales"] })) });
    };
    const calls = scriptedAI([JSON.stringify({ reply: "Je programme 9 quiz pour la France.", actions: [{ type: "bulk_schedule", accountIds: [tt.id], source: "write", brief: "Quiz de culture générale", count: 9, media: { folder: "Quiz" }, start: day(1), market: "fr" }] }), writer]);
    const msg = await chat(user.id, { message: "programme le dossier Quiz pour la France aux meilleures heures", timezone: "Africa/Lagos" });
    const [plan] = msg.plan as Extract<PlanAction, { type: "bulk_schedule" }>[];
    expect(plan).toMatchObject({ type: "bulk_schedule", count: 9, market: "fr", accounts: [{ id: tt.id, market: "fr" }] });
    expect((await getJob(user.id, plan.jobId)).market).toBe("fr");

    await approvePlan(user.id, msg.id);
    let job = await stepJob(user.id, plan.jobId);
    expect(calls.at(-1)!.system).toMatch(/audience in France: write every title and caption in French/);
    expect(job).toMatchObject({ status: "scheduling", market: "fr" });
    job = await stepJob(user.id, plan.jobId);
    expect(job).toMatchObject({ status: "done", scheduled: 9, failed: 0 });

    const posts = await listPosts(user.id, {});
    expect(posts).toHaveLength(9);
    const peak = new Set(["07:30", "15:00", "19:30", "10:30"]);
    for (const p of posts) {
      expect(p).toMatchObject({ market: "fr", timezone: "Europe/Paris" });
      expect(peak.has(formatInTimeZone(p.scheduledAt!, "Europe/Paris", "HH:mm"))).toBe(true);
      expect(p.targets[0].hashtags).toHaveLength(5);
      expect(p.targets[0].hashtags).not.toContain("fyp");
    }
    // Never more than France's peak slots in one day.
    const perDay = new Map<string, number>();
    for (const p of posts) perDay.set(formatInTimeZone(p.scheduledAt!, "Europe/Paris", "yyyy-MM-dd"), (perDay.get(formatInTimeZone(p.scheduledAt!, "Europe/Paris", "yyyy-MM-dd")) ?? 0) + 1);
    expect(Math.max(...perDay.values())).toBeLessThanOrEqual(3);
  });

  it("given times are read in the market's own time zone", async () => {
    const { user, tt } = await setup("us");
    await library(user.id, 2, "US");
    const writer = (p: GenerateParams) => JSON.stringify({ posts: [...p.prompt.matchAll(/n=(\d+)/g)].map((m) => ({ n: Number(m[1]), title: `Quiz ${m[1] === "1" ? "one" : "two"}`, caption: `Caption ${m[1] === "1" ? "alpha" : "beta"}`, hashtags: ["quiz"] })) });
    scriptedAI([JSON.stringify({ reply: "ok", actions: [{ type: "bulk_schedule", accountIds: [tt.id], source: "write", count: 2, media: { folder: "US" }, start: day(2), times: ["15:00"], market: "us" }] }), writer]);
    const msg = await chat(user.id, { message: "x", timezone: "Africa/Lagos" });
    const [plan] = msg.plan as Extract<PlanAction, { type: "bulk_schedule" }>[];
    await approvePlan(user.id, msg.id);
    await stepJob(user.id, plan.jobId);
    await stepJob(user.id, plan.jobId);
    const posts = await listPosts(user.id, {});
    expect(posts.map((p) => formatInTimeZone(p.scheduledAt!, "America/New_York", "HH:mm"))).toEqual(["15:00", "15:00"]);
  });

  it("refuses a bulk schedule on an account registered in the other country", async () => {
    const { user, tt } = await setup("us");
    await library(user.id, 3, "Quiz");
    scriptedAI([JSON.stringify({ reply: "ok", actions: [{ type: "bulk_schedule", accountIds: [tt.id], source: "write", count: 3, media: { folder: "Quiz" }, market: "fr" }] })]);
    const msg = await chat(user.id, { message: "x", timezone: "UTC" });
    expect(msg.plan).toBeNull();
    expect(msg.content).toMatch(/registered in USA; a France schedule needs accounts registered in France/);
  });
});
