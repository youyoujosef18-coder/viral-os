/**
 * The Publishing Manager chat: commands become plans of checked actions, and nothing is created or
 * scheduled until the user approves the plan.
 */
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema, serviceDb } from "@/lib/db/client";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { approvePlan, chat, dismissPlan, ensurePublisher, listMessages, PUBLISHER_NAME, type PlanAction } from "@/lib/services/publisher";
import { listPosts } from "@/lib/services/publishing";
import { saveUpload } from "@/lib/services/media";
import { createConnection, createUser } from "../helpers";

afterEach(() => setAIProviderForTests(null));

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(2048, 1)]);

/** A test AI that answers each chat turn from a script and records the prompts. */
function scriptedAI(answers: (string | ((p: GenerateParams) => string))[]) {
  const calls: GenerateParams[] = [];
  setAIProviderForTests({
    name: "mock",
    model: "mock-1",
    generateText: async (p: GenerateParams) => {
      calls.push(p);
      const a = answers.shift() ?? "{}";
      return typeof a === "function" ? a(p) : a;
    },
  });
  return calls;
}

async function setup() {
  const user = await createUser();
  const yt = await createConnection(user.id, "youtube");
  const tt = await createConnection(user.id, "tiktok");
  const video = await saveUpload(user.id, { name: "launch.mp4", type: "video/mp4", buffer: MP4 });
  return { user, yt, tt, video };
}

const tomorrow = () => {
  const d = new Date(Date.now() + 24 * 3600_000);
  return `${d.toISOString().slice(0, 10)}T18:00`;
};

describe("Publishing Manager", () => {
  it("is hired onto the AI Team the first time the chat opens", async () => {
    const { user } = await setup();
    const a = await ensurePublisher(user.id);
    expect(a).toMatchObject({ name: PUBLISHER_NAME, team: true, role: "publisher", enabled: true });
    expect((await ensurePublisher(user.id)).id).toBe(a.id);
  });

  it("turns a command into a plan, and schedules only after approval", async () => {
    const { user, tt, video } = await setup();
    const calls = scriptedAI([
      JSON.stringify({
        reply: "I'll schedule your launch video on TikTok tomorrow at 18:00.",
        actions: [{ type: "schedule_post", title: "Launch", caption: "It's live", hashtags: ["#launch"], mediaId: video.id, accountIds: [tt.id], when: tomorrow(), privacy: null }],
      }),
    ]);
    const msg = await chat(user.id, { message: "post launch.mp4 on tiktok tomorrow 6pm", timezone: "UTC" });
    // The AI saw the real ids and the user's timezone.
    expect(calls[0].prompt).toContain(`id=${video.id}`);
    expect(calls[0].prompt).toContain(`id=${tt.id}`);
    expect(calls[0].prompt).toContain("(UTC)");
    expect(msg.planStatus).toBe("proposed");
    const plan = msg.plan as PlanAction[];
    expect(plan[0]).toMatchObject({ type: "schedule_post", mediaName: "launch.mp4", accounts: [{ id: tt.id, platform: "tiktok", privacy: "SELF_ONLY" }] });
    expect(await listPosts(user.id, {})).toHaveLength(0); // nothing created yet

    const done = await approvePlan(user.id, msg.id);
    expect(done.planStatus).toBe("done");
    const posts = await listPosts(user.id, {});
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ title: "Launch", baseCaption: "It's live", status: "scheduled", mediaAssetId: video.id });
    expect(posts[0].targets[0]).toMatchObject({ connectionId: tt.id, status: "scheduled", privacy: "SELF_ONLY", hashtags: ["launch"] });
    expect(posts[0].scheduledAt?.toISOString().slice(11, 16)).toBe("18:00");
    // Approving twice doesn't post twice.
    await expect(approvePlan(user.id, msg.id)).rejects.toMatchObject({ status: 409 });
    expect(await listPosts(user.id, {})).toHaveLength(1);
  });

  it("reads times in the user's timezone", async () => {
    const { user, yt, video } = await setup();
    scriptedAI([JSON.stringify({ reply: "ok", actions: [{ type: "schedule_post", title: "T", mediaId: video.id, accountIds: [yt.id], when: tomorrow() }] })]);
    const msg = await chat(user.id, { message: "tomorrow 6pm", timezone: "Africa/Lagos" });
    const at = new Date((msg.plan as { when: string }[])[0].when);
    expect(at.toISOString().slice(11, 16)).toBe("17:00"); // 18:00 in Lagos (UTC+1)
  });

  it("drops what it can't do and says why: made-up ids, past times, no media", async () => {
    const { user, yt, video } = await setup();
    scriptedAI([
      JSON.stringify({
        reply: "Here's the plan.",
        actions: [
          { type: "schedule_post", title: "Ghost", mediaId: "00000000-0000-4000-8000-000000000000", accountIds: [yt.id], when: "now" },
          { type: "schedule_post", title: "Old", mediaId: video.id, accountIds: [yt.id], when: "2020-01-01T10:00" },
          { type: "schedule_post", title: "Nothing to post", mediaId: null, accountIds: [yt.id], when: "now" },
          { type: "schedule_post", title: "Fine", mediaId: video.id, accountIds: ["youtube"], when: "now" },
        ],
      }),
    ]);
    const msg = await chat(user.id, { message: "do it", timezone: "UTC" });
    const plan = msg.plan as PlanAction[];
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ title: "Fine", when: null, accounts: [{ id: yt.id }] });
    expect(msg.content).toContain("isn't in your library");
    expect(msg.content).toContain("is in the past");
    expect(msg.content).toContain("has no media file");
  });

  it("answers questions without a plan, and falls back to plain text when the JSON is broken", async () => {
    const { user } = await setup();
    scriptedAI([JSON.stringify({ reply: "Nothing is scheduled yet.", actions: [] }), "not json", "still not json", "Tell me which video to post."]);
    const q = await chat(user.id, { message: "what's scheduled?", timezone: "UTC" });
    expect(q).toMatchObject({ content: "Nothing is scheduled yet.", planStatus: null });
    const r = await chat(user.id, { message: "post something", timezone: "UTC" });
    expect(r).toMatchObject({ content: "Tell me which video to post.", planStatus: null });
    const history = await listMessages(user.id);
    expect(history.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("reschedules and cancels existing posts, and a dismissed plan does nothing", async () => {
    const { user, yt, video } = await setup();
    scriptedAI([JSON.stringify({ reply: "ok", actions: [{ type: "schedule_post", title: "A", mediaId: video.id, accountIds: [yt.id], when: tomorrow() }] })]);
    await approvePlan(user.id, (await chat(user.id, { message: "schedule A", timezone: "UTC" })).id);
    const [post] = await listPosts(user.id, {});

    const later = new Date(Date.now() + 3 * 24 * 3600_000).toISOString().slice(0, 10) + "T09:30";
    scriptedAI([JSON.stringify({ reply: "Moving it.", actions: [{ type: "reschedule_post", postId: post.id, when: later }] })]);
    const move = await chat(user.id, { message: "move A to later", timezone: "UTC" });
    const dismissed = await dismissPlan(user.id, move.id);
    expect(dismissed.planStatus).toBe("dismissed");
    await expect(approvePlan(user.id, move.id)).rejects.toMatchObject({ status: 409 });

    scriptedAI([JSON.stringify({ reply: "Moving it.", actions: [{ type: "reschedule_post", postId: post.id, when: later }] })]);
    await approvePlan(user.id, (await chat(user.id, { message: "move A", timezone: "UTC" })).id);
    expect((await listPosts(user.id, {}))[0].scheduledAt?.toISOString().slice(11, 16)).toBe("09:30");

    scriptedAI([JSON.stringify({ reply: "Cancelling.", actions: [{ type: "cancel_post", postId: post.id }] })]);
    const cancel = await approvePlan(user.id, (await chat(user.id, { message: "cancel A", timezone: "UTC" })).id);
    expect(cancel.result).toEqual([expect.objectContaining({ ok: true })]);
    expect((await listPosts(user.id, {}))[0].status).toBe("cancelled");
  });

  it("only sees and acts on the user's own accounts, media and posts", async () => {
    const a = await setup();
    const b = await setup();
    const calls = scriptedAI([JSON.stringify({ reply: "ok", actions: [{ type: "schedule_post", title: "X", mediaId: a.video.id, accountIds: [a.yt.id], when: "now" }] })]);
    const msg = await chat(b.user.id, { message: "post X", timezone: "UTC" });
    expect(calls[0].prompt).not.toContain(a.video.id);
    expect(msg.plan).toBeNull();
    await expect(approvePlan(a.user.id, msg.id)).rejects.toMatchObject({ status: 404 });
    const [row] = await serviceDb().select().from(schema.publisherMessages).where(eq(schema.publisherMessages.id, msg.id));
    expect(row.userId).toBe(b.user.id);
  });
});

describe("Publishing Manager bulk schedules", () => {
  async function library(userId: string, n: number, folder = "Batch") {
    const { saveUpload } = await import("@/lib/services/media");
    const out = [];
    for (let i = 0; i < n; i++) out.push(await saveUpload(userId, { name: `clip-${String(i + 1).padStart(3, "0")}.mp4`, type: "video/mp4", buffer: Buffer.concat([MP4, Buffer.from(String(i))]) }, { folder }));
    return out;
  }
  const { stepJob, getJob, parsePastedRows } = awaitImports();
  function awaitImports() {
    return {
      stepJob: (u: string, id: string) => import("@/lib/services/publisher-bulk").then((m) => m.stepJob(u, id)),
      getJob: (u: string, id: string) => import("@/lib/services/publisher-bulk").then((m) => m.getJob(u, id)),
      parsePastedRows: (t: string) => import("@/lib/services/publisher-bulk").then((m) => m.parsePastedRows(t)),
    };
  }
  const day = (offset: number) => new Date(Date.now() + offset * 24 * 3600_000).toISOString().slice(0, 10);

  it("reads a pasted list: one post per line with its own caption and hashtags", async () => {
    const rows = await parsePastedRows(`Schedule these on TikTok:\nclip-001.mp4 | ${day(1)} 18:00 | First caption | #one #two\nclip-002.mp4\t${day(2)} 9:30\tSecond, with a comma\t#three\nnot a row`);
    expect(rows).toEqual([
      expect.objectContaining({ media: "clip-001.mp4", caption: "First caption", hashtags: ["one", "two"] }),
      expect.objectContaining({ media: "clip-002.mp4", caption: "Second, with a comma", hashtags: ["three"] }),
    ]);
  });

  it("schedules a pasted list after approval, each post with its own caption, hashtags and time", async () => {
    const { user, tt } = await setup();
    await library(user.id, 3);
    const list = [1, 2, 3].map((i) => `clip-00${i}.mp4 | ${day(i)} 18:00 | Caption number ${i} | #tag${i}`).join("\n");
    const calls = scriptedAI([JSON.stringify({ reply: "I'll schedule your 3 posts.", actions: [{ type: "bulk_schedule", accountIds: [tt.id], source: "pasted" }] })]);
    const msg = await chat(user.id, { message: `Schedule these on TikTok\n${list}`, timezone: "UTC" });
    // The AI got a summary, not the whole list.
    expect(calls[0].prompt).toContain("[Pasted list: 3 posts");
    const plan = msg.plan as Extract<PlanAction, { type: "bulk_schedule" }>[];
    expect(plan[0]).toMatchObject({ type: "bulk_schedule", count: 3, source: "pasted" });
    await approvePlan(user.id, msg.id);
    let job = await stepJob(user.id, plan[0].jobId);
    expect(job).toMatchObject({ status: "done", scheduled: 3, failed: 0 });
    const posts = (await listPosts(user.id, {})).sort((a, b) => a.scheduledAt!.getTime() - b.scheduledAt!.getTime());
    expect(posts.map((p) => p.baseCaption)).toEqual(["Caption number 1", "Caption number 2", "Caption number 3"]);
    expect(posts.map((p) => p.targets[0].hashtags)).toEqual([["tag1"], ["tag2"], ["tag3"]]);
    expect(posts.every((p) => p.status === "scheduled")).toBe(true);
    // Stepping a finished job does nothing more.
    job = await stepJob(user.id, plan[0].jobId);
    expect((await listPosts(user.id, {})).length).toBe(3);
  });

  it("writes a different caption for every post in batches, then schedules them on daily slots", async () => {
    const { user, yt } = await setup();
    await library(user.id, 30, "Tuyauterie");
    const answers: (string | ((p: GenerateParams) => string))[] = [
      JSON.stringify({ reply: "I'll schedule 30 posts, 2 a day.", actions: [{ type: "bulk_schedule", accountIds: [yt.id], source: "write", brief: "Show the pipework, French, end with a question", count: 30, media: { folder: "Tuyauterie" }, start: day(1), times: ["09:00", "18:00"] }] }),
    ];
    const writer = (p: GenerateParams) => {
      const ns = [...p.prompt.matchAll(/n=(\d+)/g)].map((m) => Number(m[1]));
      return JSON.stringify({ posts: ns.map((n) => ({ n, title: `Titre ${n}`, caption: `Légende unique ${n}`, hashtags: [`tag${n}`, "tuyauterie"] })) });
    };
    answers.push(writer, writer);
    const calls = scriptedAI(answers);
    const msg = await chat(user.id, { message: "schedule the Tuyauterie folder on YouTube, 2 a day from tomorrow at 9 and 18, a different caption for each", timezone: "UTC" });
    const plan = msg.plan as Extract<PlanAction, { type: "bulk_schedule" }>[];
    expect(plan[0]).toMatchObject({ count: 30, source: "write" });
    expect(await listPosts(user.id, {})).toHaveLength(0);
    await approvePlan(user.id, msg.id);
    let job = await stepJob(user.id, plan[0].jobId);
    expect(job).toMatchObject({ status: "writing", written: 25 });
    job = await stepJob(user.id, plan[0].jobId);
    expect(job).toMatchObject({ status: "scheduling", written: 30 });
    expect(calls.at(-1)!.prompt).toContain("Show the pipework, French, end with a question");
    job = await stepJob(user.id, plan[0].jobId);
    expect(job).toMatchObject({ status: "done", scheduled: 30 });
    const posts = await listPosts(user.id, {});
    expect(new Set(posts.map((p) => p.baseCaption)).size).toBe(30);
    const times = posts.map((p) => p.scheduledAt!.toISOString().slice(11, 16));
    expect(new Set(times)).toEqual(new Set(["09:00", "18:00"]));
    const days = new Set(posts.map((p) => p.scheduledAt!.toISOString().slice(0, 10)));
    expect(days.size).toBe(15);
  });

  it("refuses plans over the daily cap or with fewer files than posts", async () => {
    const { user, tt } = await setup();
    await library(user.id, 5);
    const times = Array.from({ length: 16 }, (_, i) => `${String(i + 6).padStart(2, "0")}:00`);
    scriptedAI([
      JSON.stringify({ reply: "ok", actions: [{ type: "bulk_schedule", accountIds: [tt.id], source: "write", count: 20, media: { all: true }, repeatMedia: true, start: day(1), times }] }),
      JSON.stringify({ reply: "ok", actions: [{ type: "bulk_schedule", accountIds: [tt.id], source: "write", count: 20, media: { all: true }, start: day(1), times: ["10:00"] }] }),
    ]);
    const over = await chat(user.id, { message: "16 a day", timezone: "UTC" });
    expect(over.plan).toBeNull();
    expect(over.content).toContain("more than VIRAL OS allows for tiktok");
    const few = await chat(user.id, { message: "20 posts", timezone: "UTC" });
    expect(few.plan).toBeNull();
    expect(few.content).toContain("you asked for 20 posts but picked");
  });

  it("handles 1,000 posts in one plan", async () => {
    const { user, yt } = await setup();
    const assets = await library(user.id, 2);
    // Reuse two files for a big pasted list (the user's list decides what's posted).
    const lines = Array.from({ length: 1000 }, (_, i) => `${assets[i % 2].filename} | ${day(1 + Math.floor(i / 20))} ${String(6 + Math.floor((i % 20) / 2)).padStart(2, "0")}:${(i % 2) * 30 === 0 ? "00" : "30"} | Caption ${i + 1} | #p${i + 1}`);
    scriptedAI([JSON.stringify({ reply: "I'll schedule 1000 posts.", actions: [{ type: "bulk_schedule", accountIds: [yt.id], source: "pasted" }] })]);
    const msg = await chat(user.id, { message: `On YouTube:\n${lines.join("\n")}`, timezone: "UTC" });
    const plan = msg.plan as Extract<PlanAction, { type: "bulk_schedule" }>[];
    expect(msg.content).not.toContain("left out");
    expect(plan?.[0]?.count).toBe(1000);
    const j = await getJob(user.id, plan[0].jobId);
    expect(j.total).toBe(1000);
  });
});

describe("TikTok inbox drafts in the publishing queue", () => {
  it("marks the post as waiting for the creator, and Retry later confirms it", async () => {
    const { setAdapterForTests } = await import("@/lib/providers/platforms");
    const { scriptedAdapter } = await import("../helpers");
    const { createPost, queuePost, processTarget, getPostDetail } = await import("@/lib/services/publishing");
    const { user, tt, video } = await setup();
    const post = await createPost(user.id, { title: "Inbox", baseCaption: "c", mediaAssetId: video.id, targets: [{ connectionId: tt.id, caption: "c", hashtags: [], privacy: "SELF_ONLY" }] });
    const adapter = scriptedAdapter("tiktok", [
      { state: "needs_user", uploadRef: { publishId: "v_inbox", uploaded: true, mode: "inbox" }, message: "Sent to your TikTok inbox as a draft.", code: "tiktok_inbox" },
      { state: "published", providerPostId: "77", url: null, uploadRef: {} },
    ]);
    setAdapterForTests("tiktok", adapter);
    try {
      await queuePost(user.id, post.id, {});
      let d = await getPostDetail(user.id, post.id);
      await processTarget(d.targets[0].id);
      d = await getPostDetail(user.id, post.id);
      expect(d.targets[0]).toMatchObject({ status: "requires_user_action", lastErrorCode: "tiktok_inbox" });
      // It keeps being checked in the background: due again in 20 minutes.
      const { findDueTargets, processModeFor } = await import("@/lib/services/publishing");
      expect(d.targets[0].nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 19 * 60_000);
      expect((await findDueTargets(50, user.id)).map((x) => x.id)).not.toContain(d.targets[0].id);
      await serviceDb().update(schema.postTargets).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.postTargets.id, d.targets[0].id));
      const due = (await findDueTargets(50, user.id)).find((x) => x.id === d.targets[0].id)!;
      expect(processModeFor(due)).toBe("poll");
      await processTarget(due.id, processModeFor(due));
      d = await getPostDetail(user.id, post.id);
      expect(d.targets[0].status).toBe("published");
    } finally {
      setAdapterForTests("tiktok", null);
    }
  });
});

describe("TikTok accounts set to Upload-Post", () => {
  it("publish at the scheduled time through Upload-Post instead of VIRAL OS's TikTok app", async () => {
    const { setFetchForTests } = await import("@/lib/providers/http");
    const { resetEnvCache } = await import("@/lib/env");
    const { createPost, queuePost, processTarget, getPostDetail } = await import("@/lib/services/publishing");
    const { user, tt, video } = await setup();
    await serviceDb().update(schema.platformConnections).set({ settings: { posting: { defaultPrivacy: "PUBLIC_TO_EVERYONE", tiktok: { via: "upload-post", uploadPostProfile: "joe" } } } }).where(eq(schema.platformConnections.id, tt.id));
    const prev = process.env.UPLOAD_POST_API_KEY;
    process.env.UPLOAD_POST_API_KEY = "k";
    resetEnvCache();
    const urls: string[] = [];
    setFetchForTests(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/api/upload")) return new Response(JSON.stringify({ success: true, request_id: "r1" }), { status: 200 });
      if (url.includes("/uploadposts/status")) return new Response(JSON.stringify({ status: "completed", results: [{ platform: "tiktok", success: true, post_url: "https://www.tiktok.com/@joe/video/9", platform_post_id: "9" }] }), { status: 200 });
      throw new Error(`unexpected ${url}`);
    });
    try {
      const post = await createPost(user.id, { title: "Public", baseCaption: "hello", mediaAssetId: video.id, targets: [{ connectionId: tt.id, caption: "", hashtags: [], privacy: "PUBLIC_TO_EVERYONE" }] });
      await queuePost(user.id, post.id, {});
      let d = await getPostDetail(user.id, post.id);
      await processTarget(d.targets[0].id, "publish");
      d = await getPostDetail(user.id, post.id);
      expect(d.targets[0].status).toBe("processing");
      await serviceDb().update(schema.postTargets).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.postTargets.id, d.targets[0].id));
      await processTarget(d.targets[0].id, "poll");
      d = await getPostDetail(user.id, post.id);
      expect(d.targets[0]).toMatchObject({ status: "published", publicationUrl: "https://www.tiktok.com/@joe/video/9" });
      expect(urls.some((u) => u.includes("open.tiktokapis.com"))).toBe(false);
    } finally {
      setFetchForTests(null);
      process.env.UPLOAD_POST_API_KEY = prev;
      resetEnvCache();
    }
  });
});

describe("TikTok accounts set to Lime Social", () => {
  it("publish at the scheduled time through Lime Social instead of VIRAL OS's TikTok app", async () => {
    const { setFetchForTests } = await import("@/lib/providers/http");
    const { resetEnvCache } = await import("@/lib/env");
    const { createPost, queuePost, processTarget, getPostDetail } = await import("@/lib/services/publishing");
    const { user, tt, video } = await setup();
    await serviceDb().update(schema.platformConnections).set({ settings: { posting: { defaultPrivacy: "PUBLIC_TO_EVERYONE", tiktok: { via: "lime-social", limeSocialUsername: "joe" } } } }).where(eq(schema.platformConnections.id, tt.id));
    const prev = process.env.LIME_SOCIAL_API_KEY;
    process.env.LIME_SOCIAL_API_KEY = "k";
    resetEnvCache();
    const urls: string[] = [];
    setFetchForTests(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/v1/post")) return new Response(JSON.stringify({ success: true, data: { request_id: "l1", status: "pending" } }), { status: 201 });
      if (url.endsWith("/v1/status/l1")) return new Response(JSON.stringify({ success: true, data: { status: "Completed", results: [{ platform: "tiktok", user: "joe", status: "completed", success: true }] } }), { status: 200 });
      throw new Error(`unexpected ${url}`);
    });
    try {
      const post = await createPost(user.id, { title: "Public", baseCaption: "hello", mediaAssetId: video.id, targets: [{ connectionId: tt.id, caption: "", hashtags: [], privacy: "PUBLIC_TO_EVERYONE" }] });
      await queuePost(user.id, post.id, {});
      let d = await getPostDetail(user.id, post.id);
      await processTarget(d.targets[0].id, "publish");
      d = await getPostDetail(user.id, post.id);
      expect(d.targets[0].status).toBe("processing");
      await serviceDb().update(schema.postTargets).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.postTargets.id, d.targets[0].id));
      await processTarget(d.targets[0].id, "poll");
      d = await getPostDetail(user.id, post.id);
      expect(d.targets[0].status).toBe("published");
      expect(urls.some((u) => u.includes("open.tiktokapis.com"))).toBe(false);
    } finally {
      setFetchForTests(null);
      process.env.LIME_SOCIAL_API_KEY = prev;
      resetEnvCache();
    }
  });
});

describe("A posting service that is down", () => {
  it("keeps retrying every 30 minutes past the usual 5 attempts instead of failing the post", async () => {
    const { setFetchForTests } = await import("@/lib/providers/http");
    const { resetEnvCache } = await import("@/lib/env");
    const { createPost, queuePost, processTarget, getPostDetail, MAX_ATTEMPTS } = await import("@/lib/services/publishing");
    const { user, tt, video } = await setup();
    await serviceDb().update(schema.platformConnections).set({ settings: { posting: { tiktok: { via: "lime-social", limeSocialUsername: "joe" } } } }).where(eq(schema.platformConnections.id, tt.id));
    const prev = process.env.LIME_SOCIAL_API_KEY;
    process.env.LIME_SOCIAL_API_KEY = "k";
    resetEnvCache();
    setFetchForTests(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "CERT_HAS_EXPIRED" } });
    });
    try {
      const post = await createPost(user.id, { title: "P", baseCaption: "hi", mediaAssetId: video.id, targets: [{ connectionId: tt.id, caption: "", hashtags: [], privacy: "PUBLIC_TO_EVERYONE" }] });
      await queuePost(user.id, post.id, {});
      let d = await getPostDetail(user.id, post.id);
      const id = d.targets[0].id;
      await serviceDb().update(schema.postTargets).set({ attempts: MAX_ATTEMPTS + 2 }).where(eq(schema.postTargets.id, id));
      const before = Date.now();
      await processTarget(id, "publish");
      d = await getPostDetail(user.id, post.id);
      expect(d.targets[0].status).toBe("queued");
      expect(d.targets[0].lastError).toContain("broken security certificate");
      const [row] = await serviceDb().select().from(schema.postTargets).where(eq(schema.postTargets.id, id));
      expect(row.nextAttemptAt!.getTime() - before).toBeGreaterThanOrEqual(29 * 60_000);
    } finally {
      setFetchForTests(null);
      process.env.LIME_SOCIAL_API_KEY = prev;
      resetEnvCache();
    }
  });
});
