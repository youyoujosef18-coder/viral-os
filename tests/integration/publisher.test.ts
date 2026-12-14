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
