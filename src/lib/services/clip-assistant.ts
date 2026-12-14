import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { schema, serviceDb, withUser } from "../db/client";
import { generatePlain, generateStructured } from "../providers/ai";
import { ApiError, notFound } from "../api/errors";
import { isTranscriptionConfigured } from "../clipping/transcript";
import { createClipJob, createPostFromClip, deleteClip, listClipJobs, requestRender, retryClipJob, updateClip } from "./clipping";
import { hireTeam } from "./team";
import { logger } from "../logger";

/**
 * The Clip Producer: an AI Team member you talk to in Clip Studio. It reads your videos, clip jobs and
 * clips, and turns commands ("make 8 short clips from my newest video", "retitle clip 2 and render it")
 * into a plan of Clip Studio actions. Nothing runs until you approve the plan; then the normal Clip
 * Studio service does the work, with the same checks as the page's own buttons.
 */
export const CLIP_PRODUCER_NAME = "Clip Producer";

// ------------------------------------------------------------------ what the AI may propose

const s = z.string().trim();
const num = z.coerce.number();
const aiActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("clip_video"),
    assetId: s.min(1),
    count: num.int().min(1).max(20).default(5),
    minSeconds: num.min(5).max(170).default(15),
    maxSeconds: num.min(8).max(180).default(60),
    transcript: z.enum(["auto", "none"]).default("none"),
    aspect: z.enum(["9:16", "1:1", "16:9"]).default("9:16"),
    captions: z.boolean().default(true),
  }),
  z.object({
    type: z.literal("clip_youtube"),
    url: s.min(1).max(500),
    count: num.int().min(1).max(20).default(5),
    minSeconds: num.min(5).max(170).default(15),
    maxSeconds: num.min(8).max(180).default(60),
  }),
  z.object({
    type: z.literal("edit_clip"),
    clipId: s.min(1),
    title: s.min(1).max(120).nullable().optional(),
    hook: s.max(300).nullable().optional(),
    caption: s.max(2200).nullable().optional(),
    hashtags: z.array(s.max(40)).max(20).nullable().optional(),
    startSec: num.min(0).nullable().optional(),
    endSec: num.min(0).nullable().optional(),
  }),
  z.object({ type: z.literal("render_clip"), clipId: s.min(1) }),
  z.object({ type: z.literal("clip_to_post"), clipId: s.min(1) }),
  z.object({ type: z.literal("delete_clip"), clipId: s.min(1) }),
  z.object({ type: z.literal("retry_job"), jobId: s.min(1) }),
]);
const aiTurnSchema = z.object({ reply: s.min(1).max(4000), actions: z.array(aiActionSchema).max(24).default([]) });
type AiAction = z.infer<typeof aiActionSchema>;

const SHAPE = `{
  "reply": "Short answer to the user (what you plan to do, or the question you need answered)",
  "actions": [
    { "type": "clip_video", "assetId": "<video id>", "count": 5, "minSeconds": 15, "maxSeconds": 60, "transcript": "none", "aspect": "9:16", "captions": true },
    { "type": "clip_youtube", "url": "https://www.youtube.com/watch?v=…", "count": 5, "minSeconds": 15, "maxSeconds": 60 },
    { "type": "edit_clip", "clipId": "<clip id>", "title": "…", "hook": null, "caption": null, "hashtags": null, "startSec": null, "endSec": null },
    { "type": "render_clip", "clipId": "<clip id>" },
    { "type": "clip_to_post", "clipId": "<clip id>" },
    { "type": "delete_clip", "clipId": "<clip id>" },
    { "type": "retry_job", "jobId": "<job id>" }
  ]
}`;

/** A checked action, with names resolved for display. Stored with the assistant's message. */
export type ClipPlanAction =
  | { type: "clip_video"; assetId: string; videoName: string; count: number; minSeconds: number; maxSeconds: number; transcript: "auto" | "none"; aspect: "9:16" | "1:1" | "16:9"; captions: boolean }
  | { type: "clip_youtube"; url: string; count: number; minSeconds: number; maxSeconds: number }
  | { type: "edit_clip"; clipId: string; clipTitle: string; changes: { title?: string; hook?: string | null; caption?: string; hashtags?: string[]; startSec?: number; endSec?: number }; summary: string }
  | { type: "render_clip" | "clip_to_post" | "delete_clip"; clipId: string; clipTitle: string }
  | { type: "retry_job"; jobId: string; jobName: string };
export type ClipActionResult = { ok: boolean; message: string; jobId?: string; clipId?: string; postId?: string };

// ------------------------------------------------------------------ context

type Video = { id: string; filename: string; durationSeconds: number | null; createdAt: Date; folder: string };
type ClipLite = { id: string; jobId: string; rank: number; title: string; startSec: number; endSec: number; status: string; computedScore: number; hook: string | null; hashtags: string[]; assetId: string | null; error: string | null };

export async function loadClipWorkspace(userId: string) {
  const jobs = (await listClipJobs(userId)).slice(0, 15);
  return withUser(userId, async (tx) => {
    const videos: Video[] = await tx
      .select({ id: schema.mediaAssets.id, filename: schema.mediaAssets.filename, durationSeconds: schema.mediaAssets.durationSeconds, createdAt: schema.mediaAssets.createdAt, folder: schema.mediaAssets.folder })
      .from(schema.mediaAssets)
      .where(eq(schema.mediaAssets.kind, "video"))
      .orderBy(desc(schema.mediaAssets.createdAt))
      .limit(30);
    const clips: ClipLite[] = jobs.length
      ? await tx
          .select({ id: schema.clips.id, jobId: schema.clips.jobId, rank: schema.clips.rank, title: schema.clips.title, startSec: schema.clips.startSec, endSec: schema.clips.endSec, status: schema.clips.status, computedScore: schema.clips.computedScore, hook: schema.clips.hook, hashtags: schema.clips.hashtags, assetId: schema.clips.assetId, error: schema.clips.error })
          .from(schema.clips)
          .where(inArray(schema.clips.jobId, jobs.map((j) => j.id)))
          .orderBy(desc(schema.clips.createdAt))
          .limit(80)
      : [];
    return { videos, jobs, clips, transcription: isTranscriptionConfigured() };
  });
}
type Workspace = Awaited<ReturnType<typeof loadClipWorkspace>>;

const fmtT = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

export function clipContextText(ws: Workspace) {
  const lines: string[] = [];
  lines.push(
    ws.videos.length
      ? `Videos in the media library (newest first):\n${ws.videos.map((v) => `- id=${v.id} | "${v.filename}"${v.durationSeconds ? ` | ${fmtT(v.durationSeconds)}` : ""} | folder ${v.folder} | added ${v.createdAt.toISOString().slice(0, 10)}`).join("\n")}`
      : "Videos in the media library: none. To clip a file, the user uploads it in Media Library first (or gives a YouTube link).",
  );
  lines.push(`Automatic transcription (speech-to-text for captions and better moment picking): ${ws.transcription ? "available" : "not configured; use transcript \"none\""}.`);
  if (ws.jobs.length) {
    lines.push(
      `Clip jobs (newest first):\n${ws.jobs
        .map((j, i) => {
          const clips = ws.clips.filter((c) => c.jobId === j.id).sort((a, b) => a.rank - b.rank);
          const head = `${i + 1}. job id=${j.id} | ${j.sourceType === "youtube" ? "YouTube" : "file"} "${j.sourceFilename}" | ${j.status}${j.error ? ` (${j.error.slice(0, 100)})` : ""} | ${j.clipCount} clips, ${j.readyCount} rendered`;
          const rows = clips.map((c) => `   - clip id=${c.id} | #${c.rank} "${c.title}" | ${fmtT(c.startSec)}–${fmtT(c.endSec)} (${Math.round(c.endSec - c.startSec)}s) | score ${Math.round(c.computedScore)} | ${c.status}${c.error ? ` (${c.error.slice(0, 80)})` : ""}${c.hashtags.length ? ` | #${c.hashtags.join(" #")}` : ""}`);
          return [head, ...rows].join("\n");
        })
        .join("\n")}`,
    );
  } else lines.push("Clip jobs: none yet.");
  return lines.join("\n\n");
}

const SYSTEM = `You are the Clip Producer on the creator's AI team in VIRAL OS. You run Clip Studio: you turn long videos into short clips, then polish, render and hand them to the Publishing Center.
You can propose these actions:
- clip_video: start a clip job on a video from the media library (count 1-20 clips, minSeconds/maxSeconds per clip, transcript "auto" or "none", aspect 9:16 / 1:1 / 16:9, burned-in captions on or off).
- clip_youtube: start a clip job from a YouTube link (clips play in YouTube's player; nothing is downloaded).
- edit_clip: change a clip's title, hook, caption, hashtags or start/end (seconds). Leave a field null to keep it. Changing start/end re-renders the clip.
- render_clip: render (or re-render) a clip into a video file.
- clip_to_post: create a draft post in the Publishing Center from a rendered clip.
- delete_clip: delete a clip.
- retry_job: retry a failed clip job.
Rules:
- Use only the video, job and clip ids listed in the workspace. Never invent ids.
- "my newest/latest video" = the first video listed. "clip 3" = the clip with that number (#3) in the job the user means (the newest job if they don't say).
- Length words: short = 15-30s, medium = 30-60s, long = 60-90s. Default 5 clips of 15-60s, 9:16 with captions.
- Use transcript "auto" only when the workspace says it's available and the user wants captions from speech; otherwise "none".
- Only rendered clips (status ready) can become posts. To post an unrendered clip, render it first and tell the user to come back once it's ready.
- YouTube clips (status embed) can't be rendered or posted; say so.
- Write titles, hooks, captions and hashtags in the user's language. Captions under 2,200 characters, titles under 120.
- For questions about the clips, answer from the workspace and return no actions.
- If something needed is missing or unclear, ask one short question and return no actions.
- You only propose. The user approves the plan before anything runs, so say "I'll…" and summarize the plan in one or two sentences.`;

// ------------------------------------------------------------------ checking a plan

/** Turn what the AI proposed into checked actions; anything that can't be done becomes a note instead. */
export function checkClipPlan(raw: AiAction[], ws: Workspace) {
  const actions: ClipPlanAction[] = [];
  const notes: string[] = [];
  const clipById = (id: string) => ws.clips.find((c) => c.id === id);
  for (const a of raw) {
    try {
      if (a.type === "clip_video") {
        const v = ws.videos.find((x) => x.id === a.assetId);
        if (!v) throw new Error("that video isn't in your media library");
        const min = Math.min(a.minSeconds, a.maxSeconds);
        const max = Math.max(a.minSeconds, a.maxSeconds, Math.min(180, min + 3));
        if (v.durationSeconds && min > v.durationSeconds) throw new Error(`"${v.filename}" is only ${fmtT(v.durationSeconds)} long, shorter than a ${min}s clip`);
        const transcript = a.transcript === "auto" && !ws.transcription ? "none" : a.transcript;
        actions.push({ type: "clip_video", assetId: v.id, videoName: v.filename, count: a.count, minSeconds: min, maxSeconds: max, transcript, aspect: a.aspect, captions: a.captions });
      } else if (a.type === "clip_youtube") {
        if (!/(youtube\.com|youtu\.be)\//i.test(a.url)) throw new Error(`"${a.url}" isn't a YouTube link`);
        const min = Math.min(a.minSeconds, a.maxSeconds);
        const max = Math.max(a.minSeconds, a.maxSeconds, Math.min(180, min + 3));
        actions.push({ type: "clip_youtube", url: a.url, count: a.count, minSeconds: min, maxSeconds: max });
      } else if (a.type === "retry_job") {
        const j = ws.jobs.find((x) => x.id === a.jobId);
        if (!j) throw new Error("I couldn't find that clip job");
        if (j.status !== "failed") throw new Error(`the job "${j.sourceFilename}" didn't fail, so there's nothing to retry`);
        actions.push({ type: "retry_job", jobId: j.id, jobName: j.sourceFilename });
      } else {
        const c = clipById(a.clipId);
        if (!c) throw new Error("I couldn't find that clip");
        if (a.type === "edit_clip") {
          const changes: Extract<ClipPlanAction, { type: "edit_clip" }>["changes"] = {};
          const said: string[] = [];
          if (a.title) {
            changes.title = a.title;
            said.push(`title "${a.title}"`);
          }
          if (a.hook !== undefined && a.hook !== null) {
            changes.hook = a.hook || null;
            said.push(a.hook ? `hook "${a.hook}"` : "no hook");
          }
          if (a.caption !== undefined && a.caption !== null) {
            changes.caption = a.caption;
            said.push("new caption");
          }
          if (a.hashtags) {
            const tags = a.hashtags.map((h) => h.replace(/^#+/, "").trim()).filter(Boolean);
            changes.hashtags = tags;
            said.push(`hashtags ${tags.map((h) => `#${h}`).join(" ")}`);
          }
          if (a.startSec !== undefined && a.startSec !== null) changes.startSec = a.startSec;
          if (a.endSec !== undefined && a.endSec !== null) changes.endSec = a.endSec;
          if (changes.startSec !== undefined || changes.endSec !== undefined) {
            const st = changes.startSec ?? c.startSec, en = changes.endSec ?? c.endSec;
            if (en - st < 1) throw new Error(`clip "${c.title}" would be shorter than 1 second`);
            if (en - st > 180) throw new Error(`clip "${c.title}" would be longer than 3 minutes`);
            said.push(`trim to ${fmtT(st)}–${fmtT(en)}${c.status === "embed" ? "" : " (re-renders)"}`);
          }
          if (!said.length) throw new Error(`no change was given for clip "${c.title}"`);
          actions.push({ type: "edit_clip", clipId: c.id, clipTitle: c.title, changes, summary: said.join(", ") });
        } else {
          if (a.type === "render_clip" && c.status === "embed") throw new Error(`"${c.title}" plays in YouTube's player and can't be rendered`);
          if (a.type === "render_clip" && (c.status === "queued" || c.status === "rendering")) throw new Error(`"${c.title}" is already rendering`);
          if (a.type === "clip_to_post" && c.status !== "ready") throw new Error(`"${c.title}" isn't rendered yet, so it can't become a post${c.status === "embed" ? " (YouTube clips can't be posted)" : "; render it first"}`);
          actions.push({ type: a.type, clipId: c.id, clipTitle: c.title });
        }
      }
    } catch (err) {
      notes.push((err as Error).message);
    }
  }
  return { actions, notes };
}

// ------------------------------------------------------------------ chat

/** The Clip Producer's team record (hired the first time the chat is used). */
export async function ensureClipProducer(userId: string) {
  const find = () => withUser(userId, async (tx) => (await tx.select().from(schema.agents).where(and(eq(schema.agents.team, true), eq(schema.agents.name, CLIP_PRODUCER_NAME))))[0]);
  const existing = await find();
  if (existing) return existing;
  await hireTeam(userId, [CLIP_PRODUCER_NAME]);
  return (await find())!;
}

export async function listClipMessages(userId: string, limit = 60) {
  const rows = await serviceDb().select().from(schema.clipMessages).where(eq(schema.clipMessages.userId, userId)).orderBy(desc(schema.clipMessages.createdAt)).limit(limit);
  return rows.reverse();
}

function historyText(rows: Awaited<ReturnType<typeof listClipMessages>>) {
  const status = (s: string | null) => (s === "done" ? "approved and done" : s === "dismissed" ? "dismissed by the user" : s === "partial" ? "approved, partly failed" : "waiting for approval");
  return rows
    .slice(-12)
    .map((m) => {
      if (m.role === "user") return `User: ${m.content.slice(0, 1500)}`;
      const plan = (m.plan as ClipPlanAction[] | null) ?? [];
      const planText = plan.length ? ` [proposed ${plan.length} action(s): ${plan.map((a) => `${a.type} ${"clipTitle" in a ? `"${a.clipTitle}"` : "videoName" in a ? `"${a.videoName}"` : "url" in a ? a.url : `"${a.jobName}"`}`).join("; ")}; ${status(m.planStatus)}]` : "";
      return `You: ${m.content}${planText}`;
    })
    .join("\n");
}

const chatInput = z.object({ message: z.string().trim().min(1).max(20_000) });

/** One chat turn: the AI answers and may propose a plan. Both messages are saved only after the AI answered. */
export async function clipChat(userId: string, raw: unknown) {
  const { message } = chatInput.parse(raw);
  const [ws, history] = await Promise.all([loadClipWorkspace(userId), listClipMessages(userId, 20)]);
  const prompt = `Workspace:\n${clipContextText(ws)}\n\nConversation so far:\n${historyText(history) || "(none)"}\n\nUser: ${message}`;

  let reply: string;
  let plan: ClipPlanAction[] = [];
  let provider: string | null = null;
  try {
    const res = await generateStructured(aiTurnSchema, { system: SYSTEM, prompt, maxTokens: 2500, temperature: 0.3, shapeHint: SHAPE });
    provider = `${res.provider}/${res.model}`;
    const checked = checkClipPlan(res.data.actions, ws);
    plan = checked.actions;
    reply = res.data.reply;
    if (checked.notes.length) reply += `\n\nI left out what I couldn't do: ${checked.notes.join("; ")}.`;
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== "ai_invalid_output") throw err;
    logger.warn("clip producer: structured turn failed", { err: (err as Error).message });
    const res = await generatePlain({ system: `${SYSTEM}\nAnswer in plain text only; you can't propose actions in this reply. If the user asked for something to be done, say exactly what you need to know.`, prompt, maxTokens: 800 });
    reply = res.text;
    provider = `${res.provider}/${res.model}`;
  }

  const db = serviceDb();
  await db.insert(schema.clipMessages).values({ userId, role: "user", content: message });
  const [assistant] = await db
    .insert(schema.clipMessages)
    .values({ userId, role: "assistant", content: reply, plan: plan.length ? plan : null, planStatus: plan.length ? "proposed" : null, provider })
    .returning();
  return assistant;
}

async function ownMessage(userId: string, id: string) {
  const [m] = await serviceDb().select().from(schema.clipMessages).where(and(eq(schema.clipMessages.id, id), eq(schema.clipMessages.userId, userId)));
  if (!m) throw notFound("Message");
  return m;
}

/** Carry out a proposed plan, action by action; each one reports its own result. */
export async function approveClipPlan(userId: string, messageId: string) {
  const m = await ownMessage(userId, messageId);
  if (m.planStatus !== "proposed") throw new ApiError(409, m.planStatus === "dismissed" ? "This plan was dismissed." : "This plan was already carried out.", "plan_closed");
  const claimed = await serviceDb()
    .update(schema.clipMessages)
    .set({ planStatus: "partial" })
    .where(and(eq(schema.clipMessages.id, m.id), eq(schema.clipMessages.planStatus, "proposed")))
    .returning({ id: schema.clipMessages.id });
  if (!claimed.length) throw new ApiError(409, "This plan is already being carried out.", "plan_closed");

  const results: ClipActionResult[] = [];
  for (const a of (m.plan as ClipPlanAction[]) ?? []) {
    try {
      results.push(await runClipAction(userId, a));
    } catch (err) {
      const e = err as ApiError & { details?: unknown; issues?: { message: string }[] };
      const details = Array.isArray(e.details) ? ` ${(e.details as string[]).join(" ")}` : Array.isArray(e.issues) ? ` ${e.issues.map((i) => i.message).join(" ")}` : "";
      results.push({ ok: false, message: `${e.message}${details}`.slice(0, 600) });
    }
  }
  const status = results.every((r) => r.ok) ? "done" : "partial";
  const [updated] = await serviceDb().update(schema.clipMessages).set({ planStatus: status, result: results }).where(eq(schema.clipMessages.id, m.id)).returning();
  return updated;
}

async function runClipAction(userId: string, a: ClipPlanAction): Promise<ClipActionResult> {
  switch (a.type) {
    case "clip_video": {
      const job = await createClipJob(userId, {
        assetId: a.assetId,
        minSeconds: a.minSeconds,
        maxSeconds: a.maxSeconds,
        count: a.count,
        transcriptMode: a.transcript,
        autoRender: true,
        render: { aspect: a.aspect, captions: a.captions },
      });
      return { ok: true, message: `Started clipping "${a.videoName}": ${a.count} clips of ${a.minSeconds}–${a.maxSeconds}s. They render automatically.`, jobId: job.id };
    }
    case "clip_youtube": {
      const job = (await createClipJob(userId, { source: "youtube", url: a.url, minSeconds: a.minSeconds, maxSeconds: a.maxSeconds, count: a.count })) as { id: string };
      return { ok: true, message: `Started finding ${a.count} clips in the YouTube video.`, jobId: job.id };
    }
    case "edit_clip":
      await updateClip(userId, a.clipId, a.changes);
      return { ok: true, message: `Updated "${a.changes.title ?? a.clipTitle}": ${a.summary}.`, clipId: a.clipId };
    case "render_clip":
      await requestRender(userId, a.clipId);
      return { ok: true, message: `Rendering "${a.clipTitle}".`, clipId: a.clipId };
    case "clip_to_post": {
      const post = await createPostFromClip(userId, a.clipId);
      return { ok: true, message: `Created a draft post from "${a.clipTitle}" in the Publishing Center.`, clipId: a.clipId, postId: post.id };
    }
    case "delete_clip":
      await deleteClip(userId, a.clipId);
      return { ok: true, message: `Deleted "${a.clipTitle}".` };
    case "retry_job":
      await retryClipJob(userId, a.jobId);
      return { ok: true, message: `Retrying "${a.jobName}".`, jobId: a.jobId };
  }
}

export async function dismissClipPlan(userId: string, messageId: string) {
  const m = await ownMessage(userId, messageId);
  if (m.planStatus !== "proposed") throw new ApiError(409, "This plan can't be dismissed any more.", "plan_closed");
  const [updated] = await serviceDb().update(schema.clipMessages).set({ planStatus: "dismissed" }).where(eq(schema.clipMessages.id, m.id)).returning();
  return updated;
}

export async function clearClipChat(userId: string) {
  await serviceDb().delete(schema.clipMessages).where(eq(schema.clipMessages.userId, userId));
  return { ok: true };
}
