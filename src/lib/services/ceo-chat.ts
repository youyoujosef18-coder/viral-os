import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import { schema, serviceDb, withUser } from "../db/client";
import { generatePlain, generateStructured, isAIConfigured } from "../providers/ai";
import { ApiError, notFound } from "../api/errors";
import { applyUpgrades, ceoOffice, dismissUpgrades, getCeoState, levelInfo, runCeoReview, updateCeoSettings, type CeoItem } from "./ceo";
import { nextRunFor, runTeamTask } from "./team";
import { logger } from "../logger";

/**
 * Talking to the CEO: the owner types or speaks to Claude, the CEO of the AI Team. It answers questions
 * about the team from live data (levels, XP, grades, recent work, pending upgrades) and turns commands
 * ("review the team", "pause the trend scout", "apply the upgrades") into a plan of CEO actions. Nothing
 * runs until the owner approves the plan; then the normal CEO and AI Team services do the work.
 */

// ------------------------------------------------------------------ what the CEO may propose

const s = z.string().trim();
const aiActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run_review") }),
  z.object({ type: z.literal("set_directives"), directives: s.max(4000) }),
  z.object({ type: z.literal("run_member"), agentId: s.min(1) }),
  z.object({ type: z.literal("pause_member"), agentId: s.min(1) }),
  z.object({ type: z.literal("resume_member"), agentId: s.min(1) }),
  z.object({ type: z.literal("apply_upgrades"), agentId: s.min(1).nullable().optional() }),
  z.object({ type: z.literal("dismiss_upgrades"), agentId: s.min(1).nullable().optional() }),
]);
const aiTurnSchema = z.object({ reply: s.min(1).max(4000), actions: z.array(aiActionSchema).max(12).default([]) });
type AiAction = z.infer<typeof aiActionSchema>;

const SHAPE = `{
  "reply": "Your answer to the creator",
  "actions": [
    { "type": "run_review" },
    { "type": "set_directives", "directives": "the FULL new directives text" },
    { "type": "run_member", "agentId": "<member id>" },
    { "type": "pause_member", "agentId": "<member id>" },
    { "type": "resume_member", "agentId": "<member id>" },
    { "type": "apply_upgrades", "agentId": "<member id> or null for all" },
    { "type": "dismiss_upgrades", "agentId": "<member id> or null for all" }
  ]
}`;

/** A checked action, with names resolved for display. Stored with the CEO's message. */
export type CeoPlanAction =
  | { type: "run_review" }
  | { type: "set_directives"; directives: string }
  | { type: "run_member" | "pause_member" | "resume_member"; agentId: string; agentName: string }
  | { type: "apply_upgrades" | "dismiss_upgrades"; reviewId: string; agentId: string | null; agentName: string | null; count: number };
export type CeoActionResult = { ok: boolean; message: string };

/** At most this many members run their task from one plan: each run can take a minute or two. */
const MAX_MEMBER_RUNS = 2;

// ------------------------------------------------------------------ context

export async function loadCeoWorkspace(userId: string) {
  const office = await ceoOffice(userId);
  const memberIds = office.members.map((m) => m.id);
  const since = new Date(Date.now() - 7 * 86_400_000);
  const runs = memberIds.length
    ? await withUser(userId, (tx) =>
        tx
          .select({ agentId: schema.agentRuns.agentId, status: schema.agentRuns.status, score: schema.agentRuns.score, approved: schema.agentRuns.approved, review: schema.agentRuns.review, createdAt: schema.agentRuns.createdAt })
          .from(schema.agentRuns)
          .where(and(inArray(schema.agentRuns.agentId, memberIds), gte(schema.agentRuns.createdAt, since)))
          .orderBy(desc(schema.agentRuns.createdAt))
          .limit(200),
      )
    : [];
  return { ...office, runs, latest: office.reviews[0] ?? null };
}
type Workspace = Awaited<ReturnType<typeof loadCeoWorkspace>>;

export function ceoContextText(ws: Workspace) {
  const lines: string[] = [];
  lines.push(`CEO settings: daily reviews ${ws.state.enabled ? "on" : "off"}; upgrades ${ws.state.autoApply ? "apply automatically" : "wait for the creator's approval"}; last review ${ws.state.lastReviewAt ? new Date(ws.state.lastReviewAt).toISOString().slice(0, 16) + " UTC" : "never"}${ws.state.reviewing ? "; a review is running right now" : ""}.`);
  lines.push(ws.state.directives ? `The creator's directives for the team: ${ws.state.directives}` : "The creator's directives for the team: none yet.");
  if (ws.state.priorities) lines.push(`Your current priorities for the team: ${ws.state.priorities}`);
  if (ws.members.length) {
    lines.push(
      `Team members (most XP first), with the last 7 days of work:\n${ws.members
        .map((m) => {
          const rs = ws.runs.filter((r) => r.agentId === m.id);
          const scored = rs.filter((r) => r.score !== null);
          const lastReview = rs.find((r) => r.review)?.review;
          return `- id=${m.id} | ${m.name} (${m.role}) | level ${m.level} ${m.title}, ${m.xp} XP (${m.progress}% to next) | ${m.enabled ? "active" : "paused"} | runs ${m.schedule} | pass mark ${m.minScore}/10 | ${rs.length} runs, ${rs.filter((r) => r.approved).length} approved, ${rs.filter((r) => r.status === "failed").length} failed${scored.length ? `, average score ${(scored.reduce((a, r) => a + (r.score ?? 0), 0) / scored.length).toFixed(1)}` : ""}${lastReview ? ` | last reviewer note: ${lastReview.slice(0, 200)}` : ""}`;
        })
        .join("\n")}`,
    );
  } else lines.push("Team members: none hired yet (the creator hires the team on the AI Team page).");
  if (ws.latest) {
    const items = ws.latest.items as CeoItem[];
    const pending = items.filter((i) => i.upgradeStatus === "proposed");
    lines.push(
      `Your latest review (${new Date(ws.latest.createdAt).toISOString().slice(0, 16)} UTC, by ${ws.latest.provider ?? "unknown model"}): ${ws.latest.summary}\nGrades: ${items.map((i) => `${i.agentName} ${i.grade} (+${i.xpAwarded} XP${i.levelAfter > i.levelBefore ? `, levelled up to ${i.levelAfter}` : ""}; improve: ${i.improve || "-"})`).join("; ")}\n${pending.length ? `Upgrades waiting for the creator's approval: ${pending.map((i) => `${i.agentName} (${i.why ?? "see review"})`).join("; ")}` : "No upgrades waiting for approval."}`,
    );
  } else lines.push("Reviews: none yet.");
  return lines.join("\n\n");
}

const SYSTEM = `You are Claude, the CEO of the creator's AI team inside VIRAL OS. The creator (the owner) talks to you directly, by text or by voice. You know every team member's level, XP, grades and recent work from the workspace data, and you can run the team.
You can propose these actions:
- run_review: review the whole team now (grades, XP, priorities, upgrade proposals).
- set_directives: replace the creator's standing directives that every member follows. Write the FULL new text, keeping existing directives unless the creator wants them changed.
- run_member: have one member do their task now (at most ${MAX_MEMBER_RUNS} per plan; each takes a minute or two).
- pause_member / resume_member: stop or restart a member's scheduled work.
- apply_upgrades / dismiss_upgrades: act on the upgrades from your latest review, for one member (agentId) or all (null).
Rules:
- Use only member ids listed in the workspace, and only inside actions: never show an id to the creator; call members by name. Never invent ids, numbers, scores or results.
- For questions ("who's performing best?", "what should we focus on?"), answer from the workspace and return no actions.
- If something needed is missing or unclear, ask one short question and return no actions.
- You only propose. The creator approves the plan before anything runs, so say "I'll…" and summarize the plan in a sentence.
- Answer in the language the creator used (French, Arabic, English…). Be direct and specific, like a CEO briefing the founder.`;

const VOICE = `The creator is speaking to you and your reply will be read aloud. Reply in one to three short spoken sentences: no lists, no markdown, no ids, no symbols, no emojis.`;

// ------------------------------------------------------------------ checking a plan

export function checkCeoPlan(raw: AiAction[], ws: Workspace) {
  const actions: CeoPlanAction[] = [];
  const notes: string[] = [];
  const member = (id: string) => ws.members.find((m) => m.id === id);
  const pendingFor = (agentId: string | null) => ((ws.latest?.items as CeoItem[] | undefined) ?? []).filter((i) => i.upgradeStatus === "proposed" && (!agentId || i.agentId === agentId));
  let memberRuns = 0;
  const seen = new Set<string>();
  for (const a of raw) {
    try {
      const key = JSON.stringify(a);
      if (seen.has(key)) continue;
      seen.add(key);
      if (a.type === "run_review") {
        if (!ws.state.enabled) throw new Error("the CEO is turned off, so it can't review the team (turn daily reviews on in the CEO office)");
        if (!ws.members.length) throw new Error("there's no team to review yet");
        if (ws.state.reviewing) throw new Error("a review is already running");
        actions.push({ type: "run_review" });
      } else if (a.type === "set_directives") {
        if (a.directives === ws.state.directives) throw new Error("the directives would stay the same");
        actions.push({ type: "set_directives", directives: a.directives });
      } else if (a.type === "apply_upgrades" || a.type === "dismiss_upgrades") {
        const agentId = a.agentId ?? null;
        const m = agentId ? member(agentId) : null;
        if (agentId && !m) throw new Error("I couldn't find that team member");
        const pending = pendingFor(agentId);
        if (!ws.latest || !pending.length) throw new Error(`there are no upgrades waiting${m ? ` for ${m.name}` : ""}`);
        actions.push({ type: a.type, reviewId: ws.latest.id, agentId, agentName: m?.name ?? null, count: pending.length });
      } else {
        const m = member(a.agentId);
        if (!m) throw new Error("I couldn't find that team member");
        if (a.type === "run_member") {
          if (!m.enabled) throw new Error(`${m.name} is paused; resume them first`);
          if (++memberRuns > MAX_MEMBER_RUNS) throw new Error(`only ${MAX_MEMBER_RUNS} members can run from one plan, so ${m.name} was left out`);
        }
        if (a.type === "pause_member" && !m.enabled) throw new Error(`${m.name} is already paused`);
        if (a.type === "resume_member" && m.enabled) throw new Error(`${m.name} is already active`);
        actions.push({ type: a.type, agentId: m.id, agentName: m.name });
      }
    } catch (err) {
      notes.push((err as Error).message);
    }
  }
  return { actions, notes };
}

// ------------------------------------------------------------------ chat

export async function listCeoMessages(userId: string, limit = 60) {
  const rows = await serviceDb().select().from(schema.ceoMessages).where(eq(schema.ceoMessages.userId, userId)).orderBy(desc(schema.ceoMessages.createdAt)).limit(limit);
  return rows.reverse();
}

function actionLabel(a: CeoPlanAction) {
  switch (a.type) {
    case "run_review": return "review the team";
    case "set_directives": return "replace the directives";
    case "apply_upgrades": case "dismiss_upgrades": return `${a.type === "apply_upgrades" ? "apply" : "dismiss"} ${a.count} upgrade(s)${a.agentName ? ` for ${a.agentName}` : ""}`;
    default: return `${a.type.replace("_member", "")} ${a.agentName}`;
  }
}

function historyText(rows: Awaited<ReturnType<typeof listCeoMessages>>) {
  const status = (st: string | null) => (st === "done" ? "approved and done" : st === "dismissed" ? "dismissed by the creator" : st === "partial" ? "approved, partly failed" : "waiting for approval");
  return rows
    .slice(-14)
    .map((m) => {
      if (m.role === "user") return `Creator${m.via === "voice" ? " (spoken)" : ""}: ${m.content.slice(0, 1500)}`;
      const plan = (m.plan as CeoPlanAction[] | null) ?? [];
      return `You: ${m.content}${plan.length ? ` [proposed: ${plan.map(actionLabel).join("; ")}; ${status(m.planStatus)}]` : ""}`;
    })
    .join("\n");
}

const chatInput = z.object({ message: z.string().trim().min(1).max(8000), voice: z.boolean().default(false) });

/** One turn: the CEO answers and may propose a plan. Both messages are saved only after it answered. */
export async function ceoChat(userId: string, raw: unknown) {
  const { message, voice } = chatInput.parse(raw);
  if (!isAIConfigured()) throw new ApiError(503, "The CEO needs Claude on your computer (AI Team → Your computer) or an AI key.", "not_configured");
  await getCeoState(userId);
  const [ws, history] = await Promise.all([loadCeoWorkspace(userId), listCeoMessages(userId, 20)]);
  const system = voice ? `${SYSTEM}\n${VOICE}` : SYSTEM;
  const prompt = `Workspace:\n${ceoContextText(ws)}\n\nConversation so far:\n${historyText(history) || "(none)"}\n\nCreator${voice ? " (spoken)" : ""}: ${message}`;

  let reply: string;
  let plan: CeoPlanAction[] = [];
  let provider: string | null = null;
  try {
    const res = await generateStructured(aiTurnSchema, { system, prompt, maxTokens: voice ? 900 : 2000, temperature: 0.4, shapeHint: SHAPE, preferClaude: true });
    provider = `${res.provider}/${res.model}`;
    const checked = checkCeoPlan(res.data.actions, ws);
    plan = checked.actions;
    reply = res.data.reply;
    if (checked.notes.length) reply += voice ? ` I left something out: ${checked.notes[0]}.` : `\n\nI left out what I couldn't do: ${checked.notes.join("; ")}.`;
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== "ai_invalid_output") throw err;
    logger.warn("ceo chat: structured turn failed", { err: (err as Error).message });
    const res = await generatePlain({ system: `${system}\nAnswer in plain text only; you can't propose actions in this reply. If the creator asked for something to be done, say exactly what you need to know.`, prompt, maxTokens: 700, preferClaude: true });
    reply = res.text.trim();
    provider = `${res.provider}/${res.model}`;
  }

  const db = serviceDb();
  await db.insert(schema.ceoMessages).values({ userId, role: "user", content: message, via: voice ? "voice" : "text" });
  const [assistant] = await db
    .insert(schema.ceoMessages)
    .values({ userId, role: "assistant", content: reply, plan: plan.length ? plan : null, planStatus: plan.length ? "proposed" : null, provider })
    .returning();
  return assistant;
}

async function ownMessage(userId: string, id: string) {
  const [m] = await serviceDb().select().from(schema.ceoMessages).where(and(eq(schema.ceoMessages.id, id), eq(schema.ceoMessages.userId, userId)));
  if (!m) throw notFound("Message");
  return m;
}

/** Carry out an approved plan, step by step; each step reports its own result. */
export async function approveCeoPlan(userId: string, messageId: string) {
  const m = await ownMessage(userId, messageId);
  if (m.planStatus !== "proposed") throw new ApiError(409, m.planStatus === "dismissed" ? "This plan was dismissed." : "This plan was already carried out.", "plan_closed");
  const claimed = await serviceDb()
    .update(schema.ceoMessages)
    .set({ planStatus: "partial" })
    .where(and(eq(schema.ceoMessages.id, m.id), eq(schema.ceoMessages.planStatus, "proposed")))
    .returning({ id: schema.ceoMessages.id });
  if (!claimed.length) throw new ApiError(409, "This plan is already being carried out.", "plan_closed");

  const results: CeoActionResult[] = [];
  for (const a of (m.plan as CeoPlanAction[]) ?? []) {
    try {
      results.push(await runCeoAction(userId, a));
    } catch (err) {
      results.push({ ok: false, message: (err as Error).message.slice(0, 600) });
    }
  }
  const status = results.every((r) => r.ok) ? "done" : "partial";
  const [updated] = await serviceDb().update(schema.ceoMessages).set({ planStatus: status, result: results }).where(eq(schema.ceoMessages.id, m.id)).returning();
  return updated;
}

async function setEnabled(userId: string, agentId: string, enabled: boolean) {
  const [current] = await withUser(userId, (tx) => tx.select({ schedule: schema.agents.schedule }).from(schema.agents).where(and(eq(schema.agents.id, agentId), eq(schema.agents.team, true))));
  if (!current) throw notFound("Team member");
  await withUser(userId, (tx) =>
    tx
      .update(schema.agents)
      .set({ enabled, ...(enabled ? { nextRunAt: nextRunFor(current.schedule) } : {}), updatedAt: new Date() })
      .where(eq(schema.agents.id, agentId)),
  );
}

async function runCeoAction(userId: string, a: CeoPlanAction): Promise<CeoActionResult> {
  switch (a.type) {
    case "run_review": {
      const r = await runCeoReview(userId, "manual");
      return { ok: true, message: `Review done: ${r.summary}` };
    }
    case "set_directives":
      await updateCeoSettings(userId, { directives: a.directives });
      return { ok: true, message: "Updated the directives every team member follows." };
    case "run_member": {
      const run = (await runTeamTask(userId, a.agentId, "manual")) as { score?: number | null; approved?: boolean; status?: string };
      const how = run?.score != null ? ` Scored ${run.score}/10${run.approved ? " and passed" : ", below the pass mark"}.` : "";
      return { ok: run?.status !== "failed", message: `${a.agentName} finished their task.${how}` };
    }
    case "pause_member":
      await setEnabled(userId, a.agentId, false);
      return { ok: true, message: `Paused ${a.agentName}.` };
    case "resume_member":
      await setEnabled(userId, a.agentId, true);
      return { ok: true, message: `${a.agentName} is back on their schedule.` };
    case "apply_upgrades": {
      const r = await applyUpgrades(userId, a.reviewId, a.agentId ?? undefined);
      const n = (r.items as CeoItem[]).filter((i) => i.upgradeStatus === "applied" && (!a.agentId || i.agentId === a.agentId)).length;
      return { ok: true, message: `Applied ${n} upgrade(s)${a.agentName ? ` for ${a.agentName}` : ""}. You can undo each one in the CEO office.` };
    }
    case "dismiss_upgrades":
      await dismissUpgrades(userId, a.reviewId, a.agentId ?? undefined);
      return { ok: true, message: `Dismissed the upgrade(s)${a.agentName ? ` for ${a.agentName}` : ""}.` };
  }
}

export async function dismissCeoPlan(userId: string, messageId: string) {
  const m = await ownMessage(userId, messageId);
  if (m.planStatus !== "proposed") throw new ApiError(409, "This plan can't be dismissed any more.", "plan_closed");
  const [updated] = await serviceDb().update(schema.ceoMessages).set({ planStatus: "dismissed" }).where(eq(schema.ceoMessages.id, m.id)).returning();
  return updated;
}

export async function clearCeoChat(userId: string) {
  await serviceDb().delete(schema.ceoMessages).where(eq(schema.ceoMessages.userId, userId));
  return { ok: true };
}

/** For the chat header: the CEO's face card. */
export async function ceoChatSummary(userId: string) {
  const ws = await ceoOffice(userId);
  const teamXp = ws.members.reduce((a, m) => a + m.xp, 0);
  return { enabled: ws.state.enabled, members: ws.members.length, teamLevel: levelInfo(teamXp).level, priorities: ws.state.priorities };
}
