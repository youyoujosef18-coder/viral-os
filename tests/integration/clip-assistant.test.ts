/**
 * The Clip Producer chat in Clip Studio: commands become plans of checked Clip Studio actions, and
 * nothing runs until the user approves the plan.
 */
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema, serviceDb } from "@/lib/db/client";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { approveClipPlan, clearClipChat, clipChat, CLIP_PRODUCER_NAME, dismissClipPlan, ensureClipProducer, listClipMessages, type ClipPlanAction } from "@/lib/services/clip-assistant";
import { listPosts } from "@/lib/services/publishing";
import { saveUpload } from "@/lib/services/media";
import { TEAM_TEMPLATES } from "@/lib/services/team";
import { createUser } from "../helpers";

afterEach(() => setAIProviderForTests(null));

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(2048, 1)]);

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

const RENDER = { aspect: "9:16", reframe: "auto", focusX: 0.5, quality: "720p", captions: true, captionStyle: "bold", uppercase: true, normalizeAudio: true };

/** A user with a video, a finished clip job on it and two clips: one rendered, one not. */
async function setup() {
  const user = await createUser();
  const video = await saveUpload(user.id, { name: "podcast-ep12.mp4", type: "video/mp4", buffer: MP4 });
  await serviceDb().update(schema.mediaAssets).set({ durationSeconds: 1800 }).where(eq(schema.mediaAssets.id, video.id));
  const rendered = await saveUpload(user.id, { name: "clip-1.mp4", type: "video/mp4", buffer: MP4 });
  const [job] = await serviceDb()
    .insert(schema.clipJobs)
    .values({ userId: user.id, sourceAssetId: video.id, status: "completed", progress: 100, settings: { minSeconds: 15, maxSeconds: 60, count: 2 } })
    .returning();
  const [ready, candidate] = await serviceDb()
    .insert(schema.clips)
    .values([
      { userId: user.id, jobId: job.id, rank: 1, startSec: 60, endSec: 95, title: "The big mistake", caption: "old", computedScore: 88, scoreBreakdown: {}, status: "ready", renderSettings: RENDER, assetId: rendered.id },
      { userId: user.id, jobId: job.id, rank: 2, startSec: 300, endSec: 340, title: "Why it works", computedScore: 71, scoreBreakdown: {}, status: "candidate", renderSettings: RENDER },
    ])
    .returning();
  return { user, video, job, ready, candidate };
}

describe("Clip Producer", () => {
  it("is an AI Team member, hired the first time the chat opens", async () => {
    expect(TEAM_TEMPLATES.some((t) => t.name === CLIP_PRODUCER_NAME && t.role === "clipper")).toBe(true);
    const user = await createUser();
    const a = await ensureClipProducer(user.id);
    expect(a).toMatchObject({ name: CLIP_PRODUCER_NAME, team: true, role: "clipper", enabled: true });
    expect((await ensureClipProducer(user.id)).id).toBe(a.id);
  });

  it("plans a clip job from a video and starts it only after approval", async () => {
    const { user, video } = await setup();
    const calls = scriptedAI([
      JSON.stringify({ reply: "I'll make 6 short clips from your newest video.", actions: [{ type: "clip_video", assetId: video.id, count: 6, minSeconds: 15, maxSeconds: 30, transcript: "auto", aspect: "1:1", captions: true }] }),
    ]);
    const msg = await clipChat(user.id, { message: "make 6 short square clips from my newest video" });
    // The AI saw the real video and clip ids.
    expect(calls[0].prompt).toContain(`id=${video.id}`);
    expect(calls[0].prompt).toContain('"The big mistake"');
    expect(msg.planStatus).toBe("proposed");
    const plan = msg.plan as ClipPlanAction[];
    // Speech-to-text isn't configured in tests, so the plan falls back to no transcript.
    expect(plan[0]).toMatchObject({ type: "clip_video", videoName: "podcast-ep12.mp4", count: 6, minSeconds: 15, maxSeconds: 30, aspect: "1:1", transcript: "none" });
    const before = await serviceDb().select().from(schema.clipJobs).where(eq(schema.clipJobs.userId, user.id));
    expect(before).toHaveLength(1); // nothing started yet

    const done = await approveClipPlan(user.id, msg.id);
    expect(done.planStatus).toBe("done");
    const jobs = await serviceDb().select().from(schema.clipJobs).where(eq(schema.clipJobs.userId, user.id));
    expect(jobs).toHaveLength(2);
    const fresh = jobs.find((j) => j.status === "queued")!;
    expect(fresh.settings).toMatchObject({ count: 6, minSeconds: 15, maxSeconds: 30, autoRender: true, render: { aspect: "1:1", captions: true } });
    expect((done.result as { jobId?: string }[])[0].jobId).toBe(fresh.id);
    await expect(approveClipPlan(user.id, msg.id)).rejects.toMatchObject({ status: 409 });
  });

  it("edits, renders and posts clips, and refuses what can't be done", async () => {
    const { user, ready, candidate } = await setup();
    scriptedAI([
      JSON.stringify({
        reply: "I'll sharpen clip 1, render clip 2 and make a draft post from clip 1.",
        actions: [
          { type: "edit_clip", clipId: ready.id, title: "Stop making this mistake", hook: "You're losing views here", caption: null, hashtags: ["#growth", "creator"], startSec: null, endSec: null },
          { type: "render_clip", clipId: candidate.id },
          { type: "clip_to_post", clipId: ready.id },
          { type: "clip_to_post", clipId: candidate.id },
          { type: "delete_clip", clipId: "00000000-0000-0000-0000-000000000000" },
        ],
      }),
    ]);
    const msg = await clipChat(user.id, { message: "polish clip 1 and post it, render clip 2" });
    const plan = msg.plan as ClipPlanAction[];
    expect(plan.map((a) => a.type)).toEqual(["edit_clip", "render_clip", "clip_to_post"]);
    expect(plan[0]).toMatchObject({ clipTitle: "The big mistake", summary: expect.stringContaining("#growth #creator") });
    // What couldn't be planned is explained instead.
    expect(msg.content).toContain("isn't rendered yet");
    expect(msg.content).toContain("couldn't find that clip");

    const done = await approveClipPlan(user.id, msg.id);
    expect(done.planStatus).toBe("done");
    const rows = await serviceDb().select().from(schema.clips).where(eq(schema.clips.userId, user.id));
    expect(rows.find((c) => c.id === ready.id)).toMatchObject({ title: "Stop making this mistake", hook: "You're losing views here", hashtags: ["growth", "creator"], status: "ready" });
    expect(rows.find((c) => c.id === candidate.id)!.status).toBe("queued");
    const posts = await listPosts(user.id, {});
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ title: "Stop making this mistake", status: "draft", mediaAssetId: ready.assetId });
    expect(posts[0].baseCaption).toContain("#growth #creator");
  });

  it("trims a clip (which re-renders it) and keeps clip lengths in range", async () => {
    const { user, ready } = await setup();
    scriptedAI([
      JSON.stringify({
        reply: "I'll trim it.",
        actions: [
          { type: "edit_clip", clipId: ready.id, startSec: 62, endSec: 90 },
          { type: "edit_clip", clipId: ready.id, startSec: 0, endSec: 400 },
        ],
      }),
    ]);
    const msg = await clipChat(user.id, { message: "trim clip 1 to 62-90s" });
    expect((msg.plan as ClipPlanAction[])).toHaveLength(1);
    expect(msg.content).toContain("longer than 3 minutes");
    await approveClipPlan(user.id, msg.id);
    const [row] = await serviceDb().select().from(schema.clips).where(eq(schema.clips.id, ready.id));
    expect(row).toMatchObject({ startSec: 62, endSec: 90, status: "queued" });
  });

  it("answers questions without a plan, dismisses plans, remembers the conversation and clears it", async () => {
    const { user, candidate } = await setup();
    const calls = scriptedAI([
      JSON.stringify({ reply: "\"The big mistake\" scores highest (88) and is rendered, so post it first.", actions: [] }),
      JSON.stringify({ reply: "I'll delete it.", actions: [{ type: "delete_clip", clipId: candidate.id }] }),
    ]);
    const q = await clipChat(user.id, { message: "which clip should I post first?" });
    expect(q.plan).toBeNull();
    const del = await clipChat(user.id, { message: "delete clip 2" });
    expect(calls[1].prompt).toContain("which clip should I post first?");
    await dismissClipPlan(user.id, del.id);
    await expect(approveClipPlan(user.id, del.id)).rejects.toMatchObject({ status: 409 });
    expect(await serviceDb().select().from(schema.clips).where(eq(schema.clips.id, candidate.id))).toHaveLength(1);
    expect(await listClipMessages(user.id)).toHaveLength(4);
    await clearClipChat(user.id);
    expect(await listClipMessages(user.id)).toHaveLength(0);
  });

  it("keeps each user's chat and clips to themselves", async () => {
    const a = await setup();
    const b = await createUser();
    const answer = JSON.stringify({ reply: "I'll render it.", actions: [{ type: "render_clip", clipId: a.candidate.id }] });
    scriptedAI([answer, answer]);
    const mine = await clipChat(b.id, { message: "render that clip" });
    expect(mine.plan).toBeNull(); // b can't see a's clip
    const theirs = await clipChat(a.user.id, { message: "render clip 2" });
    expect(theirs.planStatus).toBe("proposed");
    await expect(approveClipPlan(b.id, theirs.id)).rejects.toMatchObject({ status: 404 });
    expect(await listClipMessages(b.id)).toHaveLength(2);
  });
});
