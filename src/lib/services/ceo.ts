import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, serviceDb, withUser } from "../db/client";
import { generateStructured, isAIConfigured } from "../providers/ai";
import { BrowserAIRequiredError } from "./browser-ai";
import { browserAIContext } from "../ai-context";
import { onlineRunner } from "./runner";
import { ApiError, notFound } from "../api/errors";
import { notify } from "./notifications";
import { logActivity } from "./activity";
import { logger } from "../logger";

/**
 * The CEO: Claude managing the AI Team. Once a day (and whenever the user asks) it reads every team
 * member's work since its last review (scores, reviewer feedback, failures), grades each member, awards
 * XP, sets the team's priorities, and proposes concrete upgrades to a member's instructions, task or pass
 * criteria. Upgrades apply only when the user approves them (or turns on auto-apply). The user's own
 * directives and the CEO's priorities are given to every member on every run.
 *
 * It runs on Claude when Claude is available: the user's connected computer (Claude Code, through the
 * VIRAL OS runner) when the review is started from the browser, then an Anthropic key. Otherwise the best
 * available model runs it, and each review shows which one did.
 */

export const CEO_NAME = "Claude (CEO)";

// ------------------------------------------------------------------ levels

/** Cumulative XP needed to reach a level: 100 · (level − 1)². Level 2 at 100, 3 at 400, 5 at 1,600, 10 at 8,100. */
export const xpForLevel = (level: number) => 100 * (level - 1) ** 2;
export const levelForXp = (xp: number) => Math.min(50, Math.floor(Math.sqrt(Math.max(0, xp) / 100)) + 1);
export function levelTitle(level: number) {
  return level >= 25 ? "Legend" : level >= 18 ? "Principal" : level >= 13 ? "Lead" : level >= 9 ? "Senior" : level >= 6 ? "Specialist" : level >= 4 ? "Associate" : level >= 2 ? "Junior" : "Intern";
}
export function levelInfo(xp: number) {
  const level = levelForXp(xp);
  const from = xpForLevel(level);
  const to = xpForLevel(level + 1);
  return { level, title: levelTitle(level), xp, levelStartXp: from, nextLevelXp: to, progress: Math.round(((xp - from) / Math.max(1, to - from)) * 100) };
}

/** XP from the work itself, independent of the CEO: approved results earn score × 10, reviewed misses 10, failures 0. */
export function workXp(runs: { status: string; score: number | null; approved: boolean }[]) {
  return runs.reduce((a, r) => a + (r.status !== "succeeded" ? 0 : r.approved ? (r.score ?? 7) * 10 : 10), 0);
}
const GRADE_BONUS: Record<string, number> = { A: 50, B: 30, C: 10, D: 0 };

// ------------------------------------------------------------------ state

export async function getCeoState(userId: string) {
  const db = serviceDb();
  const [row] = await db.select().from(schema.ceoState).where(eq(schema.ceoState.userId, userId));
  if (row) return row;
  const [created] = await db.insert(schema.ceoState).values({ userId }).onConflictDoNothing().returning();
  return created ?? (await db.select().from(schema.ceoState).where(eq(schema.ceoState.userId, userId)))[0];
}

const settingsInput = z.object({ enabled: z.boolean().optional(), autoApply: z.boolean().optional(), directives: z.string().max(4000).optional() });
export async function updateCeoSettings(userId: string, raw: unknown) {
  const input = settingsInput.parse(raw);
  await getCeoState(userId);
  const [row] = await serviceDb().update(schema.ceoState).set({ ...input, ...(input.directives !== undefined ? { directives: input.directives.trim() } : {}), updatedAt: new Date() }).where(eq(schema.ceoState.userId, userId)).returning();
  if (input.directives !== undefined) await logActivity(userId, { action: "ceo.directives_updated", entityType: "ceo", summary: "Updated the CEO's directives for the team" });
  return row;
}

/** What every team member is told about the company's direction (added to their workspace context). */
export async function teamDirection(userId: string): Promise<string> {
  const [row] = await serviceDb().select().from(schema.ceoState).where(eq(schema.ceoState.userId, userId));
  if (!row || !row.enabled) return "";
  const parts = [row.directives && `Directives from the creator (always follow): ${row.directives}`, row.priorities && `This week's priorities from the CEO: ${row.priorities}`].filter(Boolean);
  return parts.length ? `Company direction:\n${parts.join("\n")}` : "";
}

// ------------------------------------------------------------------ the review

const proposalSchema = z.object({
  instructions: z.string().trim().min(20).max(3000).nullable().optional(),
  task: z.string().trim().min(10).max(2000).nullable().optional(),
  criteria: z.string().trim().min(10).max(2000).nullable().optional(),
  minScore: z.coerce.number().int().min(5).max(10).nullable().optional(),
});
const aiReviewSchema = z.object({
  summary: z.string().trim().min(1).max(2000),
  priorities: z.string().trim().max(1000).default(""),
  members: z
    .array(
      z.object({
        id: z.string(),
        grade: z.enum(["A", "B", "C", "D"]),
        review: z.string().trim().min(1).max(1500),
        strengths: z.string().trim().max(500).default(""),
        improve: z.string().trim().max(500).default(""),
        upgrade: proposalSchema.nullable().optional(),
        why: z.string().trim().max(600).nullable().optional(),
      }),
    )
    .max(40),
});

const SHAPE = `{
  "summary": "Two to four sentences on how the team did and what matters most now",
  "priorities": "One or two sentences every member will be told to focus on (or empty)",
  "members": [
    { "id": "<member id>", "grade": "A|B|C|D", "review": "What they delivered and how good it was, with evidence from the runs",
      "strengths": "…", "improve": "The one thing to improve next",
      "upgrade": { "instructions": "full new instructions, or null to keep", "task": "full new task, or null", "criteria": "full new pass criteria, or null", "minScore": 7 } | null,
      "why": "Why this upgrade will make their next results better (null when no upgrade)" }
  ]
}`;

const SYSTEM = `You are Claude, the CEO of an AI team that runs a creator's business inside VIRAL OS. Every day you review each team member's work, grade them and make them better.
Grades: A = consistently excellent and on target; B = good with minor gaps; C = mixed or off-target; D = failing, or produced nothing useful.
Upgrades: propose one only when the evidence shows a concrete problem (low scores, repeated reviewer complaints, failures, off-task output) or a clear next step up for a strong member (raise the bar, sharpen the task). Write the FULL replacement text for anything you change, keeping what already works; leave the rest null. Never weaken honesty rules, never ask members to invent data, and keep instructions under 3,000 characters. A member with no runs in the period gets grade C or D with "no work this period" unless they're paused, and no upgrade unless their task is clearly the reason.
Priorities: say what the whole team should focus on next, based on the creator's directives and the results.
Be specific and fair; base everything on the run data given. Write in the creator's language if their directives are in another language.`;

type Member = typeof schema.agents.$inferSelect;
type Run = Pick<typeof schema.agentRuns.$inferSelect, "id" | "agentId" | "status" | "score" | "approved" | "review" | "error" | "output" | "createdAt" | "attempts">;

export type CeoItem = {
  agentId: string;
  agentName: string;
  grade: "A" | "B" | "C" | "D";
  review: string;
  strengths: string;
  improve: string;
  runs: number;
  approved: number;
  avgScore: number | null;
  xpAwarded: number;
  xpBefore: number;
  levelBefore: number;
  levelAfter: number;
  upgrade: { instructions?: string | null; task?: string | null; criteria?: string | null; minScore?: number | null } | null;
  why: string | null;
  previous: { instructions: string; task: string | null; criteria: string | null; minScore: number } | null;
  upgradeStatus: "none" | "proposed" | "applied" | "dismissed";
};

function runsText(m: Member, runs: Run[]) {
  if (!runs.length) return "  (no runs in this period)";
  return runs
    .slice(0, 8)
    .map((r) => `  - ${r.createdAt.toISOString().slice(0, 16)} ${r.status}${r.score !== null ? ` score ${r.score}/10` : ""}${r.approved ? " approved" : ""}${r.attempts > 1 ? ` (${r.attempts} attempts)` : ""}${r.error ? ` error: ${r.error.slice(0, 160)}` : ""}${r.review ? `\n    reviewer: ${r.review.slice(0, 300)}` : ""}${r.output ? `\n    output start: ${r.output.replace(/\s+/g, " ").slice(0, 400)}` : ""}`)
    .join("\n");
}

type ReviewData = z.infer<typeof aiReviewSchema>;

/** Claude on the user's computer: the whole team in one call (it handles long, structured answers well). */
async function wholeTeamReview(prompt: string): Promise<{ data: ReviewData; provider: string }> {
  const res = await generateStructured(aiReviewSchema, { system: SYSTEM, prompt, shapeHint: SHAPE, maxTokens: 6000, temperature: 0.3, preferClaude: true });
  return { data: res.data, provider: `${res.provider}/${res.model}` };
}

const memberSchema = aiReviewSchema.shape.members.element.omit({ id: true });
const MEMBER_SHAPE = `{ "grade": "A|B|C|D", "review": "What they delivered and how good it was, with evidence from the runs", "strengths": "…", "improve": "The one thing to improve next", "upgrade": { "instructions": "full new text or null", "task": "full new text or null", "criteria": "full new text or null", "minScore": 7 } | null, "why": "why the upgrade helps, or null" }`;
const summarySchema = aiReviewSchema.pick({ summary: true, priorities: true });
/** Server models get ~4 minutes in all (functions stop at 5). */
const SERVER_BUDGET_MS = 230_000;

/** Grade from the numbers alone, when no model could review a member in time. */
function gradeFromData(rs: Run[]): "A" | "B" | "C" | "D" {
  const scored = rs.filter((r) => r.score !== null);
  if (!scored.length) return rs.length ? "C" : "D";
  const avg = scored.reduce((a, r) => a + (r.score ?? 0), 0) / scored.length;
  return avg >= 8.5 ? "A" : avg >= 7 ? "B" : avg >= 5 ? "C" : "D";
}

/**
 * Server models (often free ones): a short call per member who worked this period, a few at a time, then a
 * short summary. Members without work are graded from the data, with no call. Each answer is small enough
 * for slow free models, and the whole review fits in one server function.
 */
async function memberByMemberReview(header: string, members: Member[], byMember: Map<string, Run[]>, memberText: (m: Member) => string): Promise<{ data: ReviewData; provider: string }> {
  const started = Date.now();
  const out: ReviewData["members"] = [];
  const providers = new Set<string>();
  const active = members.filter((m) => byMember.get(m.id)!.length);
  for (const m of members.filter((x) => !byMember.get(x.id)!.length)) {
    out.push({ id: m.id, grade: "D", review: m.enabled ? "No work in this period. Run their task (or give them a schedule) so the CEO has something to review." : "Paused: no work in this period.", strengths: "", improve: m.enabled ? "Deliver at least one result before the next review." : "", upgrade: null, why: null });
  }
  for (let i = 0; i < active.length; i += 4) {
    if (Date.now() - started > SERVER_BUDGET_MS - 70_000) {
      for (const m of active.slice(i)) out.push({ id: m.id, grade: gradeFromData(byMember.get(m.id)!), review: "Graded from scores only: the review ran out of time before the CEO could read this member's work.", strengths: "", improve: "", upgrade: null, why: null });
      break;
    }
    await Promise.all(
      active.slice(i, i + 4).map(async (m) => {
        try {
          const res = await generateStructured(memberSchema, { system: SYSTEM, prompt: `${header}\nReview this one team member:\n${memberText(m)}`, shapeHint: MEMBER_SHAPE, maxTokens: 1500, temperature: 0.3, preferClaude: true });
          providers.add(`${res.provider}/${res.model}`);
          out.push({ id: m.id, ...res.data });
        } catch (err) {
          if (err instanceof BrowserAIRequiredError) throw err;
          logger.warn("ceo: member review failed", { agentId: m.id, err: (err as Error).message });
          out.push({ id: m.id, grade: gradeFromData(byMember.get(m.id)!), review: "Graded from scores only: no AI model could review this member's work just now.", strengths: "", improve: "", upgrade: null, why: null });
        }
      }),
    );
  }
  if (active.length && !providers.size) throw new ApiError(502, "No AI model could review the team right now. Connect your computer (AI Team → Connect your computer) so Claude can run the review, or try again later.", "ai_provider_error");
  let summary = "";
  let priorities = "";
  const lines = members.map((m) => {
    const v = out.find((x) => x.id === m.id)!;
    return `- ${m.name}: grade ${v.grade}. ${v.review.slice(0, 300)}${v.improve ? ` Improve: ${v.improve.slice(0, 200)}` : ""}`;
  });
  try {
    const res = await generateStructured(summarySchema, { system: SYSTEM, prompt: `${header}\nYour grades for each member this period:\n${lines.join("\n")}\nWrite the team summary and the priorities every member will be told.`, shapeHint: '{ "summary": "two to four sentences", "priorities": "one or two sentences" }', maxTokens: 600, temperature: 0.3, preferClaude: true });
    providers.add(`${res.provider}/${res.model}`);
    summary = res.data.summary;
    priorities = res.data.priorities;
  } catch (err) {
    if (err instanceof BrowserAIRequiredError) throw err;
    const counts = (["A", "B", "C", "D"] as const).map((g) => `${out.filter((x) => x.grade === g).length} ${g}`).join(", ");
    summary = `${active.length} of ${members.length} members delivered work this period (${counts}).`;
  }
  return { data: { summary, priorities, members: out }, provider: [...providers].join(", ") || "computed from scores" };
}

/** Run the CEO's review now. Awards XP and levels at once; upgrades are proposed (or applied with auto-apply). */
export async function runCeoReview(userId: string, trigger: "manual" | "daily" = "manual") {
  const state = await getCeoState(userId);
  if (!state.enabled) throw new ApiError(409, "The CEO is turned off. Turn it on to run a review.", "disabled");
  if (!isAIConfigured()) throw new ApiError(503, "The CEO needs Claude on your computer (AI Team → Connect your computer) or an AI key.", "not_configured");
  const db = serviceDb();
  // A second press right after a review finished gets that review instead of an empty one.
  if (trigger === "manual" && state.lastReviewAt && Date.now() - state.lastReviewAt.getTime() < 120_000) {
    const [latest] = await db.select().from(schema.ceoReviews).where(eq(schema.ceoReviews.userId, userId)).orderBy(desc(schema.ceoReviews.createdAt)).limit(1);
    if (latest) return latest;
  }
  // One review at a time per user (a double click, or the daily run racing a manual one).
  const claimed = await db
    .update(schema.ceoState)
    .set({ lockedAt: new Date() })
    .where(and(eq(schema.ceoState.userId, userId), or(isNull(schema.ceoState.lockedAt), lt(schema.ceoState.lockedAt, sql`now() - interval '10 minutes'`))))
    .returning({ userId: schema.ceoState.userId });
  if (!claimed.length) throw new ApiError(409, "The CEO is already reviewing the team. Give it a minute.", "busy");
  try {
    return await review(userId, state, trigger);
  } finally {
    await db.update(schema.ceoState).set({ lockedAt: null }).where(eq(schema.ceoState.userId, userId));
  }
}

async function review(userId: string, state: typeof schema.ceoState.$inferSelect, trigger: "manual" | "daily") {
  const db = serviceDb();
  const periodEnd = new Date();
  const periodStart = state.lastReviewAt ?? new Date(periodEnd.getTime() - 7 * 86_400_000);
  const members = await withUser(userId, (tx) => tx.select().from(schema.agents).where(eq(schema.agents.team, true)).orderBy(schema.agents.createdAt));
  if (!members.length) throw new ApiError(409, "Hire your AI Team first: the CEO manages its members.", "no_team");
  const runs: Run[] = await withUser(userId, (tx) =>
    tx
      .select({ id: schema.agentRuns.id, agentId: schema.agentRuns.agentId, status: schema.agentRuns.status, score: schema.agentRuns.score, approved: schema.agentRuns.approved, review: schema.agentRuns.review, error: schema.agentRuns.error, output: schema.agentRuns.output, createdAt: schema.agentRuns.createdAt, attempts: schema.agentRuns.attempts })
      .from(schema.agentRuns)
      .where(and(inArray(schema.agentRuns.agentId, members.map((m) => m.id)), gte(schema.agentRuns.createdAt, periodStart)))
      .orderBy(desc(schema.agentRuns.createdAt)),
  );
  const byMember = new Map(members.map((m) => [m.id, runs.filter((r) => r.agentId === m.id)]));

  const memberText = (m: Member) => {
    const rs = byMember.get(m.id)!;
    const scored = rs.filter((r) => r.score !== null);
    return [
      `- id=${m.id} | ${m.name} (${m.role}) | level ${m.level} ${levelTitle(m.level)} | ${m.enabled ? "active" : "paused"} | schedule ${m.schedule} | pass mark ${m.minScore}/10`,
      `  instructions: ${m.instructions.slice(0, 1200)}`,
      `  task: ${(m.task ?? "").slice(0, 800)}`,
      `  pass criteria: ${(m.criteria ?? "").slice(0, 600)}`,
      `  this period: ${rs.length} runs, ${rs.filter((r) => r.approved).length} approved${scored.length ? `, average score ${(scored.reduce((a, r) => a + (r.score ?? 0), 0) / scored.length).toFixed(1)}` : ""}`,
      runsText(m, rs),
    ].join("\n");
  };
  const header = [
    `Review period: ${periodStart.toISOString().slice(0, 16)} to ${periodEnd.toISOString().slice(0, 16)} UTC.`,
    state.directives ? `The creator's directives: ${state.directives}` : "The creator has given no directives yet.",
    state.priorities ? `Your previous priorities: ${state.priorities}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const browser = browserAIContext();
  const viaComputer = !!browser?.remote && !browser.runner && !!(await onlineRunner(userId));
  const { data, provider } = viaComputer ? await wholeTeamReview(`${header}\nTeam members:\n${members.map(memberText).join("\n")}`) : await memberByMemberReview(header, members, byMember, memberText);

  const items: CeoItem[] = [];
  const levelUps: string[] = [];
  for (const m of members) {
    const verdict = data.members.find((x) => x.id === m.id);
    const rs = byMember.get(m.id)!;
    const scored = rs.filter((r) => r.score !== null);
    const grade = verdict?.grade ?? (rs.length ? "C" : "D");
    const xpAwarded = workXp(rs) + (rs.length ? GRADE_BONUS[grade] : 0);
    const xpAfter = m.xp + xpAwarded;
    const levelAfter = levelForXp(xpAfter);
    const raw = verdict?.upgrade ?? null;
    const upgrade = raw && (raw.instructions || raw.task || raw.criteria || (raw.minScore && raw.minScore !== m.minScore)) ? { instructions: raw.instructions ?? null, task: raw.task ?? null, criteria: raw.criteria ?? null, minScore: raw.minScore && raw.minScore !== m.minScore ? raw.minScore : null } : null;
    items.push({
      agentId: m.id,
      agentName: m.name,
      grade,
      review: verdict?.review ?? (rs.length ? "The CEO didn't comment on this member." : "No work in this period."),
      strengths: verdict?.strengths ?? "",
      improve: verdict?.improve ?? "",
      runs: rs.length,
      approved: rs.filter((r) => r.approved).length,
      avgScore: scored.length ? Number((scored.reduce((a, r) => a + (r.score ?? 0), 0) / scored.length).toFixed(1)) : null,
      xpAwarded,
      xpBefore: m.xp,
      levelBefore: m.level,
      levelAfter,
      upgrade,
      why: upgrade ? verdict?.why ?? null : null,
      previous: upgrade ? { instructions: m.instructions, task: m.task, criteria: m.criteria, minScore: m.minScore } : null,
      upgradeStatus: upgrade ? "proposed" : "none",
    });
    if (xpAwarded) await db.update(schema.agents).set({ xp: xpAfter, level: levelAfter }).where(eq(schema.agents.id, m.id));
    if (levelAfter > m.level) levelUps.push(`${m.name} → level ${levelAfter} (${levelTitle(levelAfter)})`);
  }

  const hasUpgrades = items.some((i) => i.upgradeStatus === "proposed");
  const [row] = await db
    .insert(schema.ceoReviews)
    .values({ userId, summary: data.summary, priorities: data.priorities, items, status: hasUpgrades ? "proposed" : "no_changes", trigger, provider, periodStart, periodEnd })
    .returning();
  await db.update(schema.ceoState).set({ lastReviewAt: periodEnd, priorities: data.priorities || state.priorities, updatedAt: new Date() }).where(eq(schema.ceoState.userId, userId));
  await logActivity(userId, { action: "ceo.review", entityType: "ceo_review", entityId: row.id, summary: `The CEO reviewed ${members.length} team members${levelUps.length ? `; level ups: ${levelUps.join(", ")}` : ""}` });

  let final = row;
  if (hasUpgrades && state.autoApply) final = await applyUpgrades(userId, row.id);
  const upgrades = items.filter((i) => i.upgradeStatus === "proposed").length;
  await notify(userId, {
    type: "info",
    title: `CEO review: ${items.filter((i) => i.grade === "A").length} A, ${items.filter((i) => i.grade === "B").length} B${levelUps.length ? ` · ${levelUps.length} level up${levelUps.length > 1 ? "s" : ""}` : ""}`,
    body: upgrades ? (state.autoApply ? `${upgrades} upgrade(s) applied automatically.` : `${upgrades} upgrade(s) waiting for your approval.`) : data.summary.slice(0, 200),
    link: "/ceo",
  });
  return final;
}

// ------------------------------------------------------------------ upgrades

async function ownReview(userId: string, id: string) {
  const [r] = await serviceDb().select().from(schema.ceoReviews).where(and(eq(schema.ceoReviews.id, id), eq(schema.ceoReviews.userId, userId)));
  if (!r) throw notFound("CEO review");
  return r;
}

function reviewStatus(items: CeoItem[]): typeof schema.ceoReviews.$inferSelect.status {
  const ups = items.filter((i) => i.upgradeStatus !== "none");
  if (!ups.length) return "no_changes";
  if (ups.some((i) => i.upgradeStatus === "proposed")) return ups.some((i) => i.upgradeStatus === "applied" || i.upgradeStatus === "dismissed") ? "partial" : "proposed";
  return ups.every((i) => i.upgradeStatus === "dismissed") ? "dismissed" : "applied";
}

/** Apply the proposed upgrades (all, or one member's). The previous text is kept on the review for undo. */
export async function applyUpgrades(userId: string, reviewId: string, agentId?: string) {
  const r = await ownReview(userId, reviewId);
  const items = r.items as CeoItem[];
  let applied = 0;
  for (const it of items) {
    if (it.upgradeStatus !== "proposed" || !it.upgrade || (agentId && it.agentId !== agentId)) continue;
    const u = it.upgrade;
    const set: Partial<typeof schema.agents.$inferInsert> = { updatedAt: new Date() };
    if (u.instructions) set.instructions = u.instructions;
    if (u.task) set.task = u.task;
    if (u.criteria) set.criteria = u.criteria;
    if (u.minScore) set.minScore = u.minScore;
    const done = await withUser(userId, (tx) => tx.update(schema.agents).set(set).where(eq(schema.agents.id, it.agentId)).returning({ id: schema.agents.id }));
    it.upgradeStatus = done.length ? "applied" : "dismissed";
    if (done.length) applied++;
  }
  if (agentId && !items.some((i) => i.agentId === agentId)) throw notFound("Team member in this review");
  const [row] = await serviceDb().update(schema.ceoReviews).set({ items, status: reviewStatus(items) }).where(eq(schema.ceoReviews.id, r.id)).returning();
  if (applied) await logActivity(userId, { action: "ceo.upgrades_applied", entityType: "ceo_review", entityId: r.id, summary: `Applied ${applied} upgrade(s) from the CEO` });
  return row;
}

export async function dismissUpgrades(userId: string, reviewId: string, agentId?: string) {
  const r = await ownReview(userId, reviewId);
  const items = r.items as CeoItem[];
  for (const it of items) if (it.upgradeStatus === "proposed" && (!agentId || it.agentId === agentId)) it.upgradeStatus = "dismissed";
  const [row] = await serviceDb().update(schema.ceoReviews).set({ items, status: reviewStatus(items) }).where(eq(schema.ceoReviews.id, r.id)).returning();
  return row;
}

/** Put a member's instructions, task, criteria and pass mark back to what they were before an applied upgrade. */
export async function undoUpgrade(userId: string, reviewId: string, agentId: string) {
  const r = await ownReview(userId, reviewId);
  const items = r.items as CeoItem[];
  const it = items.find((i) => i.agentId === agentId);
  if (!it || it.upgradeStatus !== "applied" || !it.previous) throw new ApiError(409, "There's no applied upgrade to undo for this member.", "nothing_to_undo");
  await withUser(userId, (tx) => tx.update(schema.agents).set({ instructions: it.previous!.instructions, task: it.previous!.task, criteria: it.previous!.criteria, minScore: it.previous!.minScore, updatedAt: new Date() }).where(eq(schema.agents.id, agentId)));
  it.upgradeStatus = "dismissed";
  const [row] = await serviceDb().update(schema.ceoReviews).set({ items, status: reviewStatus(items) }).where(eq(schema.ceoReviews.id, r.id)).returning();
  await logActivity(userId, { action: "ceo.upgrade_undone", entityType: "agent", entityId: agentId, summary: `Undid the CEO's upgrade for ${it.agentName}` });
  return row;
}

// ------------------------------------------------------------------ office data and the daily run

export async function ceoOffice(userId: string) {
  const state = await getCeoState(userId);
  const members = await withUser(userId, (tx) => tx.select().from(schema.agents).where(eq(schema.agents.team, true)).orderBy(desc(schema.agents.xp), schema.agents.createdAt));
  const reviews = await serviceDb().select().from(schema.ceoReviews).where(eq(schema.ceoReviews.userId, userId)).orderBy(desc(schema.ceoReviews.createdAt)).limit(14);
  return {
    state: { enabled: state.enabled, autoApply: state.autoApply, directives: state.directives, priorities: state.priorities, lastReviewAt: state.lastReviewAt, reviewing: !!state.lockedAt && Date.now() - state.lockedAt.getTime() < 600_000 },
    members: members.map((m) => ({ id: m.id, name: m.name, role: m.role, enabled: m.enabled, schedule: m.schedule, minScore: m.minScore, ...levelInfo(m.xp) })),
    reviews,
  };
}

const DAY_MS = 20 * 3600_000;

/** The daily review for users whose CEO is on and hasn't reviewed in about a day. Runs on server providers. */
export async function runDueCeoReviews({ budgetMs, max = 2 }: { budgetMs: number; max?: number }) {
  const started = Date.now();
  const due = await serviceDb()
    .select({ userId: schema.ceoState.userId })
    .from(schema.ceoState)
    .where(and(eq(schema.ceoState.enabled, true), or(isNull(schema.ceoState.lastReviewAt), lt(schema.ceoState.lastReviewAt, new Date(Date.now() - DAY_MS))), isNull(schema.ceoState.lockedAt)))
    .limit(max);
  let done = 0;
  for (const { userId } of due) {
    if (Date.now() - started > budgetMs) break;
    try {
      await runCeoReview(userId, "daily");
      done++;
    } catch (err) {
      if (err instanceof BrowserAIRequiredError) continue;
      logger.warn("ceo: daily review failed", { userId, err: (err as Error).message });
    }
  }
  return done;
}
