import { and, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { schema, serviceDb } from "../db/client";
import { randomToken, sha256 } from "../crypto";
import { ApiError, notFound } from "../api/errors";
import { MAX_ANSWER_CHARS, saveBrowserAnswer, type BrowserAIRequest } from "./browser-ai";
import { nextRunFor } from "./team";

/**
 * "Your computer" AI: a small script the user runs on their own computer (public/viral-os-runner.mjs)
 * answers AI prompts with the tools installed there: Claude Code signed in to their own Claude account,
 * or Ollama running an open model on their graphics card. It authenticates with a runner token, polls
 * for prompts, and stores answers the same way the in-browser model does (see browser-ai.ts).
 */
export const RUNNER_TOKEN_PREFIX = "vos_rt_";
/** A runner that polled this recently counts as online. */
export const ONLINE_MS = 60_000;
/** A claimed prompt the runner never answered goes back to the queue after this long. */
const CLAIM_TIMEOUT_MS = 4 * 60_000;
/** Prompts nobody answered are dropped after this long. */
const JOB_TTL_MS = 30 * 60_000;
const MAX_RUNNERS = 5;

export type RunnerAuth = { runnerId: string; userId: string; email: string; role: string };

export async function createRunner(userId: string, name: string) {
  const db = serviceDb();
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.aiRunners).where(and(eq(schema.aiRunners.userId, userId), isNull(schema.aiRunners.revokedAt)));
  if (n >= MAX_RUNNERS) throw new ApiError(409, `You can connect up to ${MAX_RUNNERS} computers. Remove one first.`, "limit");
  const token = `${RUNNER_TOKEN_PREFIX}${randomToken(32)}`;
  const [row] = await db.insert(schema.aiRunners).values({ userId, name: name.trim().slice(0, 60) || "My computer", tokenHash: sha256(token) }).returning();
  return { runner: publicRunner(row), token };
}

export async function listRunners(userId: string) {
  const rows = await serviceDb()
    .select()
    .from(schema.aiRunners)
    .where(and(eq(schema.aiRunners.userId, userId), isNull(schema.aiRunners.revokedAt)))
    .orderBy(desc(schema.aiRunners.createdAt));
  return rows.map(publicRunner);
}

export async function revokeRunner(userId: string, id: string) {
  const rows = await serviceDb()
    .update(schema.aiRunners)
    .set({ revokedAt: new Date() })
    .where(and(eq(schema.aiRunners.id, id), eq(schema.aiRunners.userId, userId), isNull(schema.aiRunners.revokedAt)))
    .returning({ id: schema.aiRunners.id });
  if (!rows.length) throw notFound("Computer");
  return { ok: true };
}

function publicRunner(r: typeof schema.aiRunners.$inferSelect) {
  const online = !!r.lastSeenAt && Date.now() - r.lastSeenAt.getTime() < ONLINE_MS;
  return { id: r.id, name: r.name, engine: r.engine, lastSeenAt: r.lastSeenAt, createdAt: r.createdAt, online };
}

/** The runner behind a bearer token, or null. Disabled accounts and removed computers don't count. */
export async function authenticateRunner(token: string): Promise<RunnerAuth | null> {
  if (!token.startsWith(RUNNER_TOKEN_PREFIX) || token.length > 200) return null;
  const [row] = await serviceDb()
    .select({ runnerId: schema.aiRunners.id, userId: schema.aiRunners.userId, email: schema.profiles.email, role: schema.profiles.role, disabledAt: schema.profiles.disabledAt })
    .from(schema.aiRunners)
    .innerJoin(schema.profiles, eq(schema.profiles.id, schema.aiRunners.userId))
    .where(and(eq(schema.aiRunners.tokenHash, sha256(token)), isNull(schema.aiRunners.revokedAt)))
    .limit(1);
  if (!row || row.disabledAt) return null;
  return { runnerId: row.runnerId, userId: row.userId, email: row.email, role: row.role };
}

/** The first connected computer that polled in the last minute, or null. */
export async function onlineRunner(userId: string) {
  const [row] = await serviceDb()
    .select({ id: schema.aiRunners.id, name: schema.aiRunners.name, engine: schema.aiRunners.engine })
    .from(schema.aiRunners)
    .where(and(eq(schema.aiRunners.userId, userId), isNull(schema.aiRunners.revokedAt), gt(schema.aiRunners.lastSeenAt, new Date(Date.now() - ONLINE_MS))))
    .orderBy(desc(schema.aiRunners.lastSeenAt))
    .limit(1);
  return row ?? null;
}

/** Put a prompt in the queue for the user's computer (again, if an earlier try failed). */
export async function enqueueRemoteJob(userId: string, req: BrowserAIRequest) {
  await serviceDb()
    .insert(schema.aiRemoteJobs)
    .values({ userId, key: req.key, system: req.system, prompt: req.prompt, maxTokens: req.maxTokens, json: req.json })
    .onConflictDoUpdate({
      target: [schema.aiRemoteJobs.userId, schema.aiRemoteJobs.key],
      // A finished or failed prompt asked again starts over; one still waiting or being written is left alone.
      set: { status: sql`case when ${schema.aiRemoteJobs.status} in ('done','failed') then 'pending' else ${schema.aiRemoteJobs.status} end`, error: null, createdAt: new Date() },
    });
}

export async function remoteJobStatus(userId: string, key: string) {
  const [row] = await serviceDb()
    .select({ status: schema.aiRemoteJobs.status, error: schema.aiRemoteJobs.error, claimedAt: schema.aiRemoteJobs.claimedAt })
    .from(schema.aiRemoteJobs)
    .where(and(eq(schema.aiRemoteJobs.userId, userId), eq(schema.aiRemoteJobs.key, key)));
  if (!row) return { status: "missing" as const, error: null, online: !!(await onlineRunner(userId)) };
  return { status: row.status as "pending" | "claimed" | "done" | "failed", error: row.error, online: !!(await onlineRunner(userId)) };
}

/**
 * One poll from the runner: marks it online, hands it up to `limit` waiting prompts, and lists team
 * members whose scheduled time has come. Also says how soon to poll again: quickly while the owner is
 * using the site, slowly otherwise.
 */
export async function pollRunner(auth: RunnerAuth, engine: string | null, limit = 2) {
  const db = serviceDb();
  const now = new Date();
  await db.update(schema.aiRunners).set({ lastSeenAt: now, ...(engine ? { engine: engine.slice(0, 80) } : {}) }).where(eq(schema.aiRunners.id, auth.runnerId));
  await db.delete(schema.aiRemoteJobs).where(and(eq(schema.aiRemoteJobs.userId, auth.userId), lt(schema.aiRemoteJobs.createdAt, new Date(now.getTime() - JOB_TTL_MS))));

  const waiting = await db
    .select({ id: schema.aiRemoteJobs.id })
    .from(schema.aiRemoteJobs)
    .where(
      and(
        eq(schema.aiRemoteJobs.userId, auth.userId),
        or(eq(schema.aiRemoteJobs.status, "pending"), and(eq(schema.aiRemoteJobs.status, "claimed"), lt(schema.aiRemoteJobs.claimedAt, new Date(now.getTime() - CLAIM_TIMEOUT_MS)))),
      ),
    )
    .orderBy(schema.aiRemoteJobs.createdAt)
    .limit(limit);
  const jobs = waiting.length
    ? await db
        .update(schema.aiRemoteJobs)
        .set({ status: "claimed", claimedAt: now, runnerId: auth.runnerId })
        .where(and(inArray(schema.aiRemoteJobs.id, waiting.map((w) => w.id)), inArray(schema.aiRemoteJobs.status, ["pending", "claimed"])))
        .returning({ key: schema.aiRemoteJobs.key, system: schema.aiRemoteJobs.system, prompt: schema.aiRemoteJobs.prompt, maxTokens: schema.aiRemoteJobs.maxTokens, json: schema.aiRemoteJobs.json })
    : [];

  const due = await db
    .select({ id: schema.agents.id, name: schema.agents.name })
    .from(schema.agents)
    .where(and(eq(schema.agents.userId, auth.userId), eq(schema.agents.team, true), eq(schema.agents.enabled, true), lte(schema.agents.nextRunAt, now)))
    .limit(3);

  const [p] = await db.select({ lastSeenAt: schema.profiles.lastSeenAt }).from(schema.profiles).where(eq(schema.profiles.id, auth.userId));
  const [{ recent }] = await db
    .select({ recent: sql<number>`count(*)::int` })
    .from(schema.aiRemoteJobs)
    .where(and(eq(schema.aiRemoteJobs.userId, auth.userId), gt(schema.aiRemoteJobs.createdAt, new Date(now.getTime() - 10 * 60_000))));
  const active = recent > 0 || (!!p?.lastSeenAt && now.getTime() - p.lastSeenAt.getTime() < 10 * 60_000);
  return { jobs, team: due, nextPollMs: jobs.length ? 500 : active ? 2500 : 20_000 };
}

/** The runner's answer to a queued prompt (or why it couldn't answer). */
export async function finishRemoteJob(auth: RunnerAuth, key: string, result: { text?: string; model?: string; error?: string }) {
  const db = serviceDb();
  const [job] = await db.select({ status: schema.aiRemoteJobs.status }).from(schema.aiRemoteJobs).where(and(eq(schema.aiRemoteJobs.userId, auth.userId), eq(schema.aiRemoteJobs.key, key)));
  if (!job) throw notFound("Prompt");
  if (result.text?.trim()) {
    await saveBrowserAnswer(auth.userId, key, result.text.slice(0, MAX_ANSWER_CHARS), `computer/${(result.model || "runner").slice(0, 100)}`);
    await db.update(schema.aiRemoteJobs).set({ status: "done", error: null }).where(and(eq(schema.aiRemoteJobs.userId, auth.userId), eq(schema.aiRemoteJobs.key, key)));
  } else {
    await db
      .update(schema.aiRemoteJobs)
      .set({ status: "failed", error: (result.error || "Your computer returned an empty answer.").slice(0, 500) })
      .where(and(eq(schema.aiRemoteJobs.userId, auth.userId), eq(schema.aiRemoteJobs.key, key)));
  }
  return { ok: true };
}

/** Claim a scheduled team task for this runner: moves its next run forward so nothing else starts it. */
export async function claimTeamTask(auth: RunnerAuth, agentId: string) {
  const db = serviceDb();
  const [a] = await db
    .select({ schedule: schema.agents.schedule, nextRunAt: schema.agents.nextRunAt })
    .from(schema.agents)
    .where(and(eq(schema.agents.id, agentId), eq(schema.agents.userId, auth.userId), eq(schema.agents.team, true)));
  if (!a) throw notFound("Team member");
  if (!a.nextRunAt || a.nextRunAt > new Date()) return { claimed: false };
  const rows = await db
    .update(schema.agents)
    .set({ nextRunAt: nextRunFor(a.schedule) })
    .where(and(eq(schema.agents.id, agentId), eq(schema.agents.nextRunAt, a.nextRunAt)))
    .returning({ id: schema.agents.id });
  return { claimed: rows.length > 0 };
}
