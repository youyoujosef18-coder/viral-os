import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { schema, withUser } from "../db/client";
import { generateStructured } from "../providers/ai";
import { notFound } from "../api/errors";
import { assertOwned } from "./ownership";
import { STICKMAN_DOCS, STICKMAN_MODULE } from "../niches/stickman/module.generated";
import { STICKMAN_STYLE_IDS, stickmanStyle, type StickmanStyle } from "../niches/stickman/styles";

/** What the user asks for: a topic, notes or a full script, plus the module's production choices. */
export const stickmanBriefSchema = z.object({
  brief: z.string().trim().min(3).max(12000),
  style: z.enum(STICKMAN_STYLE_IDS),
  ratio: z.enum(["16:9", "9:16"]).default("9:16"),
  durationSeconds: z.number().int().min(10).max(600).default(30),
  language: z.string().trim().min(2).max(40).default("English"),
  narration: z.enum(["voiceover", "none"]).default("voiceover"),
});
export type StickmanBrief = z.infer<typeof stickmanBriefSchema>;

const segmentSchema = z.object({
  start: z.number().min(0),
  end: z.number().min(0),
  beat: z.string(),
  visual: z.string(),
  narration: z.string().default(""),
  onScreenText: z.string().default(""),
  sound: z.string().default(""),
  /** Model Engine: the complete prompt to paste into the video model. Code Engine: the animation direction for the shot. */
  prompt: z.string(),
});

export const stickmanPlanSchema = z.object({
  title: z.string(),
  hook: z.string(),
  coreMessage: z.string(),
  styleNotes: z.string(),
  palette: z.array(z.object({ color: z.string(), meaning: z.string() })).max(6).default([]),
  cast: z.array(z.object({ name: z.string(), description: z.string() })).max(8).default([]),
  narration: z.object({ language: z.string(), voiceProfile: z.string().default(""), script: z.string().default("") }),
  sound: z.object({ music: z.string().default(""), sfx: z.string().default(""), ambience: z.string().default("") }),
  segments: z.array(segmentSchema).min(1).max(60),
  titleOptions: z.array(z.string()).max(8).default([]),
  caption: z.string().default(""),
  hashtags: z.array(z.string()).max(12).default([]),
  checks: z.array(z.string()).max(12).default([]),
});
export type StickmanPlan = z.infer<typeof stickmanPlanSchema>;

const SHAPE = `{"title":string,"hook":string,"coreMessage":string,"styleNotes":string,"palette":[{"color":string,"meaning":string}],"cast":[{"name":string,"description":string}],"narration":{"language":string,"voiceProfile":string,"script":string},"sound":{"music":string,"sfx":string,"ambience":string},"segments":[{"start":number,"end":number,"beat":string,"visual":string,"narration":string,"onScreenText":string,"sound":string,"prompt":string}],"titleOptions":[string],"caption":string,"hashtags":[string],"checks":[string]}`;

/** The module's own reference text for the style, trimmed to keep the request a sensible size. */
const CONTEXT_LIMIT = 48_000;
export function styleKnowledge(style: StickmanStyle) {
  const keys = style.engine === "A" ? [...style.docs, "storyboard"] : style.docs;
  let out = "";
  for (const k of keys) {
    const doc = STICKMAN_DOCS[k];
    if (!doc) continue;
    const room = CONTEXT_LIMIT - out.length;
    if (room < 2000) break;
    out += `\n\n===== module reference: ${k} =====\n${doc.length > room ? `${doc.slice(0, room)}\n[…trimmed]` : doc}`;
  }
  return out;
}

function system(style: StickmanStyle) {
  const engine =
    style.engine === "A"
      ? `This is the MODEL ENGINE (mode A). Produce the director's proposal and storyboard, then one standalone video-model prompt per clip in "prompt". Follow the style's prompt structure from the references exactly (for A1: an opening sentence with duration, ratio and audio, then STYLE, TIMED SEQUENCE, AUDIO, CONSTRAINTS). Repeat the full character description in every standalone prompt. Clip lengths follow the story beats; keep each clip within what video models make (usually 4-15 seconds). Never put a narrator's words inside a clip prompt: narration is a separate track.`
      : `This is the CODE ENGINE (mode B). The film will be rendered later by an agent with code. Produce the approved-script draft and the shot plan: every segment's "prompt" is the animation direction for that shot (character pose and action, props, layers, camera, what changes), not a video-model prompt. Shots change meaningfully at least every 2.5 seconds. Captions follow natural phrases of the narration.`;
  return `You are the director of the open-source "directing-stickman-videos" skill (stickman-video-director). You plan stickman and whiteboard-style videos in the style ${style.id} · ${style.name}.
${engine}
Use the module references below as your rulebook for this style: its character design, palette, pacing, sound and constraints. Where they conflict with generic advice, the references win.
- Keep the source's facts, names and numbers. Never invent statistics, quotes, product claims or testimonials.
- Open with a hook in the first 3 seconds. Every beat changes the situation; end on a payoff.
- Segments are contiguous, start at 0 and end at the target duration.
- Narration, captions and on-screen text are in the requested language. Leave narration fields empty when no narration is wanted.
- "checks" lists what the creator must still confirm or supply (voice service, image tool, facts to verify), honestly and briefly.
- Hashtags without "#", 3 to 5 of them, specific to the topic.
${styleKnowledge(style)}`;
}

function prompt(b: StickmanBrief) {
  return `Style: ${b.style}
Aspect ratio: ${b.ratio} (compose natively for it)
Target duration: ${b.durationSeconds} seconds
Language: ${b.language}
Narration: ${b.narration === "none" ? "none (picture, captions, music and sound effects only)" : "voiceover narration"}

Topic, notes or script from the creator:
"""
${b.brief}
"""`;
}

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "stickman-video";

/**
 * The message to give Claude Code on the computer where the module is installed. The module itself decides how to
 * check the setup, make the sample and ask for approval; this only hands it the approved plan.
 */
export function claudeCodeBrief(p: { title: string; style: string; ratio: string; durationSeconds: number; language: string; plan: StickmanPlan }) {
  const style = stickmanStyle(p.style);
  const shots = p.plan.segments
    .map((s, i) => `${i + 1}. [${s.start}-${s.end}s] ${s.beat}\n   Picture: ${s.visual}${s.narration ? `\n   Narration: ${s.narration}` : ""}${s.onScreenText ? `\n   On screen: ${s.onScreenText}` : ""}${s.sound ? `\n   Sound: ${s.sound}` : ""}\n   Direction: ${s.prompt}`)
    .join("\n");
  const mode =
    style?.engine === "A"
      ? `Use mode A (Model Engine). The prompts below are a draft: check them against the style rules, then help me produce the clips (Google Flow, lowest resolution test first) and edit them into one video.`
      : `Use mode B (Code Engine / Autopilot). Run the setup check (node scripts/autopilot.mjs doctor), keep the project folder in projects/${slug(p.title)} outside the skill, make the ~20 second sample with sound and captions first, and wait for my approval before rendering the full film.`;
  return `Use the directing-stickman-videos skill. Style ${p.style}${style ? ` · ${style.name}` : ""}, ${p.ratio}, about ${p.durationSeconds} seconds, ${p.language}.
${mode}
Ask me before anything that costs money. When the film is finished, tell me the MP4's path so I can upload it to VIRAL OS.

Title: ${p.plan.title}
Hook: ${p.plan.hook}
Core message: ${p.plan.coreMessage}
Style notes: ${p.plan.styleNotes}
${p.plan.cast.length ? `Cast:\n${p.plan.cast.map((c) => `- ${c.name}: ${c.description}`).join("\n")}\n` : ""}${p.plan.narration.script ? `Narration (${p.plan.narration.language}${p.plan.narration.voiceProfile ? `, ${p.plan.narration.voiceProfile}` : ""}):\n${p.plan.narration.script}\n` : "No narration.\n"}Sound: music ${p.plan.sound.music || "-"}; effects ${p.plan.sound.sfx || "-"}; ambience ${p.plan.sound.ambience || "-"}

Shot plan:
${shots}`;
}

function publicRow(row: typeof schema.stickmanProjects.$inferSelect) {
  const plan = row.plan as StickmanPlan;
  return { ...row, plan, claudeCodeBrief: claudeCodeBrief({ ...row, plan }) };
}

export async function createStickmanProject(userId: string, raw: unknown) {
  const b = stickmanBriefSchema.parse(raw);
  const style = stickmanStyle(b.style)!;
  const { data, provider, model } = await generateStructured(stickmanPlanSchema, {
    system: system(style),
    prompt: prompt(b),
    shapeHint: SHAPE,
    maxTokens: 9000,
    preferClaude: true,
  });
  const plan = { ...data, hashtags: data.hashtags.map((h) => h.replace(/^#/, "").trim()).filter(Boolean).slice(0, 5) };
  const [row] = await withUser(userId, (tx) =>
    tx
      .insert(schema.stickmanProjects)
      .values({
        userId,
        title: plan.title.slice(0, 200) || b.brief.slice(0, 80),
        style: b.style,
        engine: style.engine,
        ratio: b.ratio,
        durationSeconds: b.durationSeconds,
        language: b.language,
        brief: b.brief,
        plan,
        generatedBy: `${provider}/${model}`,
        moduleCommit: STICKMAN_MODULE.commit,
      })
      .returning(),
  );
  return publicRow(row);
}

export async function listStickmanProjects(userId: string) {
  return withUser(userId, (tx) =>
    tx
      .select({ id: schema.stickmanProjects.id, title: schema.stickmanProjects.title, style: schema.stickmanProjects.style, engine: schema.stickmanProjects.engine, ratio: schema.stickmanProjects.ratio, durationSeconds: schema.stickmanProjects.durationSeconds, status: schema.stickmanProjects.status, mediaAssetId: schema.stickmanProjects.mediaAssetId, updatedAt: schema.stickmanProjects.updatedAt })
      .from(schema.stickmanProjects)
      .orderBy(desc(schema.stickmanProjects.updatedAt))
      .limit(200),
  );
}

export async function getStickmanProject(userId: string, id: string) {
  const [row] = await withUser(userId, (tx) => tx.select().from(schema.stickmanProjects).where(eq(schema.stickmanProjects.id, id)));
  if (!row) throw notFound("Stickman video");
  return publicRow(row);
}

export const stickmanUpdateSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  status: z.enum(["planned", "rendering", "ready", "published"]).optional(),
  mediaAssetId: z.string().uuid().nullable().optional(),
  plan: stickmanPlanSchema.optional(),
});

export async function updateStickmanProject(userId: string, id: string, raw: unknown) {
  const b = stickmanUpdateSchema.parse(raw);
  await assertOwned(userId, { mediaAssets: [b.mediaAssetId] });
  const patch: Partial<typeof schema.stickmanProjects.$inferInsert> = { updatedAt: new Date() };
  if (b.title !== undefined) patch.title = b.title;
  if (b.plan !== undefined) patch.plan = b.plan;
  if (b.mediaAssetId !== undefined) {
    patch.mediaAssetId = b.mediaAssetId;
    // Attaching the finished video marks it ready, unless a status is given.
    if (b.mediaAssetId && b.status === undefined) patch.status = "ready";
  }
  if (b.status !== undefined) patch.status = b.status;
  const [row] = await withUser(userId, (tx) => tx.update(schema.stickmanProjects).set(patch).where(eq(schema.stickmanProjects.id, id)).returning());
  if (!row) throw notFound("Stickman video");
  return publicRow(row);
}

export async function deleteStickmanProject(userId: string, id: string) {
  const rows = await withUser(userId, (tx) => tx.delete(schema.stickmanProjects).where(eq(schema.stickmanProjects.id, id)).returning({ id: schema.stickmanProjects.id }));
  if (!rows.length) throw notFound("Stickman video");
  return { ok: true };
}
