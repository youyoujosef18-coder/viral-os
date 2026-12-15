import { and, desc, eq, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { schema, serviceDb, withUser } from "../db/client";
import { generatePlain, generateStructured, getWorkingAIProviders } from "../providers/ai";
import { ApiError, notFound } from "../api/errors";
import { BrowserAIRequiredError } from "./browser-ai";
import { getOverview } from "./analytics";
import { displayName } from "../account-settings";
import { notify } from "./notifications";
import { logger } from "../logger";
import { teamDirection } from "./ceo";

/**
 * AI Team: AI specialists that work on standing tasks with the workspace's real data, on demand or on a
 * schedule. Every result is scored by a reviewer against the member's pass criteria; a weak result is
 * redone once with the reviewer's feedback, and only results that pass are marked approved and saved to
 * the Results library. Runs use whatever AI is available: a server provider (free Gemini/Groq/OpenRouter
 * keys count), or the on-device model in the browser that started the run.
 */

export const TEAM_SCHEDULES = ["manual", "daily", "weekly"] as const;
export type TeamSchedule = (typeof TEAM_SCHEDULES)[number];

export type TeamTemplate = { name: string; role: string; instructions: string; task: string; criteria: string; schedule: TeamSchedule; minScore: number };

export const TEAM_TEMPLATES: TeamTemplate[] = [
  {
    name: "Head of Content Strategy",
    role: "strategist",
    instructions: "You lead content strategy for a multi-platform creator business (YouTube, TikTok, Instagram). You turn real performance data into clear priorities. You never invent numbers; when data is missing you say what to measure.",
    task: "Write this week's content plan: 7 posts (one per day) across the connected platforms. For each: platform, format, working title, hook, and the reason it should work based on the performance data provided. End with the 3 most important priorities for the week.",
    criteria: "Exactly 7 posts with platform, format, title, hook and a data-based reason each; uses only the numbers given; ends with 3 concrete priorities; no generic filler.",
    schedule: "weekly",
    minScore: 7,
  },
  {
    name: "Trend Scout",
    role: "researcher",
    instructions: "You spot content opportunities in the creator's niche from their own top and weak performers. You are specific and practical; you never claim live trend data you were not given.",
    task: "From the top and weak performers provided, find 5 content opportunities worth testing next. For each: the idea, why the data suggests it, the format, and a first-line hook.",
    criteria: "5 distinct, specific opportunities, each tied to a pattern in the provided performers; includes format and hook; does not claim outside trend data.",
    schedule: "daily",
    minScore: 7,
  },
  {
    name: "Script Writer",
    role: "writer",
    instructions: "You write short-form video scripts that hold attention: a strong hook in the first 2 seconds, one idea per video, fast pacing, a clear call to action. Original writing only.",
    task: "Write 2 ready-to-film short video scripts (30-45 seconds) on the creator's strongest topic from the data. Format each as: Hook, scene-by-scene voiceover with on-screen text, and call to action.",
    criteria: "2 complete scripts of 30-45 seconds each; hook in the first line; scene-by-scene structure with on-screen text; clear call to action; on-topic for the creator.",
    schedule: "daily",
    minScore: 7,
  },
  {
    name: "Hook Doctor",
    role: "hook_specialist",
    instructions: "You diagnose why video openings lose viewers and rewrite them into honest, high-retention hooks. You explain the psychological lever behind each hook.",
    task: "Take the creator's weakest-performing titles from the data and rewrite the opening hook for each into 3 stronger alternatives, naming the lever each one uses (curiosity, stakes, pattern break…).",
    criteria: "Covers the weak titles provided (or says there are none); 3 alternatives each; every hook names its lever; hooks are honest, not clickbait.",
    schedule: "weekly",
    minScore: 7,
  },
  {
    name: "SEO & Titles Specialist",
    role: "seo",
    instructions: "You write titles, descriptions and hashtags that are searchable and clickable without clickbait. You follow each platform's conventions and length limits.",
    task: "For the creator's 3 most promising upcoming ideas (from recent ideas, or the top performers if none), write: 3 title options (under 60 characters), a 2-sentence description, and 8 relevant hashtags each.",
    criteria: "3 ideas covered; 3 titles each under 60 characters; 2-sentence description; 8 relevant hashtags; no clickbait or false claims.",
    schedule: "weekly",
    minScore: 7,
  },
  {
    name: "Repurposing Editor",
    role: "repurposer",
    instructions: "You turn one piece of content into many: clips, carousels, text posts. You keep everything original and adapted to each platform.",
    task: "Take the creator's best-performing piece from the data and produce a repurposing pack: 4 short clip ideas (with the opening line), 1 carousel outline (6 slides), and 2 text posts.",
    criteria: "Based on a named top performer; 4 clip ideas with opening lines; a 6-slide carousel outline; 2 text posts; each adapted to its platform.",
    schedule: "weekly",
    minScore: 7,
  },
  {
    name: "Analytics Analyst",
    role: "analyst",
    instructions: "You read creator analytics like an analyst: what changed, why it likely changed, and what to do next. You only use the numbers given and say clearly when data is too thin.",
    task: "Write a performance brief from the data: headline numbers, what is working, what is not, and 3 experiments to run next week with how to measure each.",
    criteria: "Uses only the provided numbers; separates working from not working; 3 experiments each with a metric and success threshold; says when data is insufficient.",
    schedule: "weekly",
    minScore: 7,
  },
  {
    name: "Growth Engineer",
    role: "growth",
    instructions: "You design growth experiments and repeatable systems for a creator business: posting cadence, formats, cross-promotion, community loops. Practical, measurable, and low-cost.",
    task: "Propose 3 low-cost growth experiments for the next 14 days, each with: hypothesis, exact steps, the metric, the success threshold, and what to do if it works.",
    criteria: "3 experiments with hypothesis, steps, metric, threshold and follow-up; realistic for one creator to run in 14 days; no paid tools required.",
    schedule: "weekly",
    minScore: 7,
  },
  {
    name: "Publishing Manager",
    role: "publisher",
    instructions: "You run the creator's publishing schedule across their connected accounts. You keep the queue full and spread out, catch failed or stuck posts, and never schedule anything without the creator's approval. In the Publishing Center chat you turn their commands into plans they approve.",
    task: "Review the publishing queue for the next 7 days: what is scheduled, on which account and when; days or accounts with nothing planned; and anything failed or waiting for action. End with 3 concrete next steps (for example which upcoming idea or script to schedule, and when).",
    criteria: "Lists every scheduled post in the data with account and time (or says there are none); names the gaps by day and account; covers failed or stuck posts; 3 concrete next steps; uses only the data given.",
    schedule: "weekly",
    minScore: 7,
  },
  {
    name: "Clip Producer",
    role: "clipper",
    instructions: "You run Clip Studio for the creator: you turn long videos into short vertical clips, polish their titles, hooks and captions, get them rendered and hand the best ones to the Publishing Center. You never run anything without the creator's approval. In the Clip Studio chat you turn their commands into plans they approve.",
    task: "Review Clip Studio: which clip jobs finished, failed or are still running; which rendered clips are the strongest (by score) and ready to post; and which clips failed to render. End with 3 concrete next steps (for example which clips to post first, which to re-trim, or which video to clip next).",
    criteria: "Covers every clip job in the data with its status (or says there are none); names the strongest ready clips with their scores; lists failed jobs or renders; 3 concrete next steps; uses only the data given.",
    schedule: "weekly",
    minScore: 7,
  },
];

const reviewSchema = z.object({
  score: z.coerce.number().min(0).max(10),
  passed: z.boolean().optional(),
  feedback: z.string().default(""),
});

/** "SCORE: 8/10\nFEEDBACK: ..." (or close to it) from a reviewer that answered in plain text. */
export function parsePlainVerdict(text: string): { score: number; feedback: string } | null {
  const m = /score\W{0,5}(\d{1,2}(?:\.\d)?)\s*(?:\/\s*10)?/i.exec(text);
  if (!m) return null;
  const score = Number(m[1]);
  if (!Number.isFinite(score) || score < 0 || score > 10) return null;
  const fb = /feedback\W{0,3}([\s\S]+)/i.exec(text)?.[1]?.trim() ?? text.replace(m[0], "").trim();
  return { score, feedback: fb.slice(0, 1000) };
}

/** Requests get 300 s; a redo only starts if the first write and review took less than this. */
const REDO_BEFORE_MS = 110_000;

/** Day-level date so a prompt stays identical while the on-device model answers it (see browser-ai). */
const today = () => new Date().toISOString().slice(0, 10);

/** The workspace's real data the team works from: accounts, recent performance, ideas and scripts. */
export async function buildTeamContext(userId: string): Promise<string> {
  const lines: string[] = [`Date: ${today()}`];
  // The creator's directives and the CEO's priorities come first: every member works toward them.
  const direction = await teamDirection(userId).catch(() => "");
  if (direction) lines.push(direction);
  const conns = await withUser(userId, (tx) => tx.select().from(schema.platformConnections).orderBy(schema.platformConnections.createdAt));
  lines.push(
    conns.length
      ? `Connected accounts: ${conns.map((c) => `${c.platform} "${displayName(c)}"${c.accountHandle ? ` (${c.accountHandle})` : ""}`).join("; ")}`
      : "Connected accounts: none yet.",
  );
  try {
    const o = await getOverview(userId, { days: 28 });
    const k = o.kpis;
    lines.push(`Last 28 days: views ${k.views.value ?? "unknown"}, audience ${k.audience.value ?? "unknown"} (growth ${k.audience.growth ?? "unknown"}), engagement rate ${k.engagementRate.value != null ? `${(k.engagementRate.value * 100).toFixed(1)}%` : "unknown"}, posts published via VIRAL OS ${k.postsPublished.value}.`);
    const fmt = (i: { platform: string; title: string | null; metrics: Record<string, number | undefined> }) => `- [${i.platform}] "${i.title ?? "Untitled"}": ${i.metrics.views ?? "?"} views, ${i.metrics.likes ?? "?"} likes, ${i.metrics.comments ?? "?"} comments`;
    lines.push(o.top.length ? `Top performers:\n${o.top.map(fmt).join("\n")}` : "Top performers: no synced content yet.");
    if (o.under.length) lines.push(`Weakest performers:\n${o.under.map(fmt).join("\n")}`);
  } catch (err) {
    lines.push("Performance data: unavailable right now.");
    logger.warn("team context: overview failed", { err: (err as Error).message });
  }
  const ideas = await withUser(userId, (tx) => tx.select({ title: schema.ideas.title, format: schema.ideas.format }).from(schema.ideas).orderBy(desc(schema.ideas.createdAt)).limit(8));
  if (ideas.length) lines.push(`Recent ideas:\n${ideas.map((i) => `- ${i.title}${i.format ? ` (${i.format})` : ""}`).join("\n")}`);
  const scripts = await withUser(userId, (tx) => tx.select({ title: schema.scripts.title, platform: schema.scripts.platform }).from(schema.scripts).orderBy(desc(schema.scripts.updatedAt)).limit(5));
  if (scripts.length) lines.push(`Recent scripts:\n${scripts.map((s) => `- [${s.platform}] ${s.title}`).join("\n")}`);
  // The publishing queue: what's scheduled, and what failed or needs attention.
  const queue = await withUser(userId, (tx) =>
    tx
      .select({ title: schema.posts.title, status: schema.postTargets.status, platform: schema.postTargets.platform, scheduledAt: schema.postTargets.scheduledAt, lastError: schema.postTargets.lastError })
      .from(schema.postTargets)
      .innerJoin(schema.posts, eq(schema.posts.id, schema.postTargets.postId))
      .where(inArray(schema.postTargets.status, ["scheduled", "queued", "failed", "requires_user_action", "platform_approval_required"]))
      .orderBy(schema.postTargets.scheduledAt)
      .limit(30),
  );
  lines.push(
    queue.length
      ? `Publishing queue:\n${queue.map((q) => `- [${q.platform}] "${q.title}": ${q.status}${q.scheduledAt ? ` for ${q.scheduledAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}${q.lastError ? ` (${q.lastError.slice(0, 100)})` : ""}`).join("\n")}`
      : "Publishing queue: nothing scheduled or pending.",
  );
  // Clip Studio: recent clip jobs and the clips that are ready to post.
  const clipJobs = await withUser(userId, (tx) =>
    tx.select({ id: schema.clipJobs.id, status: schema.clipJobs.status, error: schema.clipJobs.error, source: schema.clipJobs.source, sourceType: schema.clipJobs.sourceType }).from(schema.clipJobs).orderBy(desc(schema.clipJobs.createdAt)).limit(10),
  );
  const clipRows = clipJobs.length
    ? await withUser(userId, (tx) =>
        tx.select({ jobId: schema.clips.jobId, title: schema.clips.title, status: schema.clips.status, start: schema.clips.startSec, end: schema.clips.endSec, score: schema.clips.computedScore }).from(schema.clips).where(inArray(schema.clips.jobId, clipJobs.map((j) => j.id))).limit(60),
      )
    : [];
  lines.push(
    clipJobs.length
      ? `Clip Studio (newest jobs first):\n${clipJobs
          .map((j) => {
            const cs = clipRows.filter((c) => c.jobId === j.id);
            const name = j.sourceType === "youtube" ? `YouTube "${String((j.source as { title?: string } | null)?.title ?? "video")}"` : "file";
            return `- job (${name}): ${j.status}${j.error ? ` (${j.error.slice(0, 80)})` : ""}; ${cs.length} clips: ${cs.map((c) => `"${c.title}" ${c.status} ${Math.round(c.end - c.start)}s score ${Math.round(c.score)}`).join("; ") || "none yet"}`;
          })
          .join("\n")}`
      : "Clip Studio: no clip jobs yet.",
  );
  return lines.join("\n");
}

type Agent = typeof schema.agents.$inferSelect;

export function nextRunFor(schedule: string, from = new Date()): Date | null {
  if (schedule === "daily") return new Date(from.getTime() + 24 * 3600_000);
  if (schedule === "weekly") return new Date(from.getTime() + 7 * 24 * 3600_000);
  return null;
}

/**
 * One member works on its task: write, review, and if the score is below the bar, redo once with the
 * reviewer's feedback. Nothing is written to the database until every AI step has answered, so when the
 * on-device model has to answer (428) and the browser repeats the request, no duplicate rows appear.
 */
export async function runTeamTask(userId: string, agentId: string, trigger: "manual" | "schedule" = "manual") {
  const agent = await withUser(userId, async (tx) => (await tx.select().from(schema.agents).where(eq(schema.agents.id, agentId)))[0]);
  if (!agent) throw notFound("Team member");
  if (!agent.enabled) throw new ApiError(409, `${agent.name} is paused. Turn them back on to run their task.`, "disabled");
  const task = agent.task?.trim() || "Do your job for this creator using the workspace data below.";
  const criteria = agent.criteria?.trim() || "Complete, specific, accurate to the data provided, and directly usable.";
  const context = await buildTeamContext(userId);

  const system = `You are "${agent.name}", a ${agent.role} on an AI team that runs a creator business inside VIRAL OS.
${agent.instructions}
Rules: use only the workspace data provided; never invent metrics, quotes or sources; if data is missing, say what is needed and still deliver your best useful work. Output format: ${agent.outputFormat}.`;
  const prompt = `Your task:\n${task}\n\nWhat a passing result looks like:\n${criteria}\n\nWorkspace data:\n${context}`;

  const write = (extra = "") => generatePlain({ system, prompt: extra ? `${prompt}\n\n${extra}` : prompt, temperature: agent.temperature, maxTokens: 3000 });
  type Verdict = { score: number | null; feedback: string };
  const review = async (output: string): Promise<Verdict> => {
    try {
      const { data } = await reviewCall(output);
      return { score: data.score, feedback: data.feedback };
    } catch (err) {
      if (err instanceof BrowserAIRequiredError) throw err;
      logger.warn("team: structured review failed, trying plain text", { agentId: agent.id, err: (err as Error).message });
    }
    // Free models often break JSON. A plain-text verdict with a fixed first line is much easier for them.
    try {
      const plain = await generatePlain({
        system: "You are a strict quality reviewer on an AI team. Score the work 0-10 against the task and pass criteria. 9-10 excellent, 7-8 good, 4-6 partial, 0-3 unusable. Penalise invented numbers.",
        prompt: `Task:\n${task}\n\nPass criteria:\n${criteria}\n\nWork to review:\n${output.slice(0, 12000)}\n\nAnswer in exactly this format:\nSCORE: <number 0-10>\nFEEDBACK: <two or three concrete sentences>`,
        maxTokens: 400,
      });
      const verdict = parsePlainVerdict(plain.text);
      if (verdict) return verdict;
    } catch (err) {
      if (err instanceof BrowserAIRequiredError) throw err;
      logger.warn("team: review failed", { agentId: agent.id, err: (err as Error).message });
    }
    // The reviewer couldn't produce a score at all: keep the work, unapproved.
    return { score: null, feedback: "The automatic review couldn't score this result. Check it yourself before using it." };
  };
  const reviewCall = (output: string) =>
    generateStructured(reviewSchema, {
      system: "You are a strict quality reviewer on an AI team. Score the work 0-10 against the pass criteria and the task. 9-10: excellent and ready to use. 7-8: good, minor gaps. 4-6: partly meets the criteria. 0-3: off-task or unusable. Penalise invented numbers. Give short, concrete feedback the author can act on.",
      prompt: `Task:\n${task}\n\nPass criteria:\n${criteria}\n\nWork to review:\n${output.slice(0, 12000)}`,
      shapeHint: '{"score": number 0-10, "passed": boolean, "feedback": string}',
      maxTokens: 600,
    });

  const started = Date.now();
  let attempt = await write();
  let verdict = await review(attempt.text);
  let attempts = 1;
  // A redo is another write and review; skip it when slow providers already used most of the request's time.
  const timeForRedo = Date.now() - started < REDO_BEFORE_MS;
  if (verdict.score !== null && verdict.score < agent.minScore && timeForRedo) {
    const retry = await write(`A reviewer scored your previous attempt ${verdict.score}/10. Feedback: ${verdict.feedback}\nProduce an improved, complete version that fixes every point.`);
    const retryVerdict = await review(retry.text);
    attempts = 2;
    if (retryVerdict.score !== null && retryVerdict.score >= verdict.score) {
      attempt = retry;
      verdict = retryVerdict;
    }
  }
  const score = verdict.score === null ? null : Math.round(verdict.score);
  const approved = score !== null && score >= agent.minScore;
  const now = new Date();
  const [run] = await withUser(userId, async (tx) => {
    await tx
      .update(schema.agents)
      .set({ lastRunAt: now, ...(trigger === "manual" && agent.schedule !== "manual" ? {} : { nextRunAt: nextRunFor(agent.schedule, now) }) })
      .where(eq(schema.agents.id, agent.id));
    return tx
      .insert(schema.agentRuns)
      .values({ userId, agentId: agent.id, input: task, output: attempt.text, status: "succeeded", score, review: verdict.feedback, approved, attempts, trigger, provider: `${attempt.provider}/${attempt.model}` })
      .returning();
  });
  if (trigger === "schedule") {
    await notify(userId, approved
      ? { type: "success", title: `${agent.name} delivered (${score}/10)`, body: task.slice(0, 140), link: "/team?tab=results" }
      : { type: "warning", title: `${agent.name}'s work needs a look${score !== null ? ` (${score}/10)` : ""}`, body: verdict.feedback.slice(0, 200), link: "/team" });
  }
  return run;
}

/** Scheduled members whose time has come. Background runs need a server AI provider (no browser is open). */
export async function runDueTeamTasks({ budgetMs, max = 3 }: { budgetMs: number; max?: number }): Promise<number> {
  // Background runs need a server provider that is actually working (no browser is open to help).
  if (budgetMs <= 0 || !(await getWorkingAIProviders()).working.length) return 0;
  const started = Date.now();
  const db = serviceDb();
  const due = await db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.team, true), eq(schema.agents.enabled, true), lte(schema.agents.nextRunAt, new Date())))
    .limit(max);
  let ran = 0;
  for (const a of due) {
    if (Date.now() - started > budgetMs) break;
    // Claim: move next_run_at forward first so two upkeep runs never start the same task.
    const claimed = await db
      .update(schema.agents)
      .set({ nextRunAt: nextRunFor(a.schedule) })
      .where(and(eq(schema.agents.id, a.id), eq(schema.agents.nextRunAt, a.nextRunAt!)))
      .returning({ id: schema.agents.id });
    if (!claimed.length) continue;
    try {
      await runTeamTask(a.userId, a.id, "schedule");
      ran++;
    } catch (err) {
      if (err instanceof BrowserAIRequiredError) break; // no server AI after all
      logger.warn("team: scheduled task failed", { agentId: a.id, err: (err as Error).message });
      await notify(a.userId, { type: "error", title: `${a.name} couldn't finish their task`, body: (err as Error).message.slice(0, 200), link: "/team" });
    }
  }
  return ran;
}

/** Add members from templates (skipping names already on the team). */
export async function hireTeam(userId: string, names: string[]) {
  const picked = TEAM_TEMPLATES.filter((t) => names.includes(t.name));
  if (!picked.length) throw new ApiError(400, "Pick at least one team member.", "validation");
  return withUser(userId, async (tx) => {
    const existing = new Set((await tx.select({ name: schema.agents.name }).from(schema.agents).where(eq(schema.agents.team, true))).map((r) => r.name));
    const fresh = picked.filter((t) => !existing.has(t.name));
    if (!fresh.length) return [];
    const now = new Date();
    return tx
      .insert(schema.agents)
      .values(fresh.map((t) => ({ userId, team: true, name: t.name, role: t.role, instructions: t.instructions, task: t.task, criteria: t.criteria, schedule: t.schedule, minScore: t.minScore, outputFormat: "markdown", temperature: 0.7, enabled: true, nextRunAt: nextRunFor(t.schedule, now) })))
      .returning();
  });
}

export type TeamMember = Agent & { runs: number; approvedRuns: number; lastScore: number | null };
