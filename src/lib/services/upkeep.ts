import { and, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { schema, serviceDb } from "../db/client";
import { logger } from "../logger";
import { autoSyncOn } from "../account-settings";
import { findDueTargets, processModeFor, processTarget } from "./publishing";
import { dispatchScheduledWorkflows } from "./automation";
import { syncConnection } from "./analytics";
import { runDueTeamTasks } from "./team";
import { stepAnyJob } from "./publisher-bulk";
import { processClipWork } from "./clipping";
import { runDueCeoReviews } from "./ceo";

/**
 * Background upkeep without a separate worker: publishes due posts, starts scheduled automations, keeps
 * analytics fresh and runs scheduled AI team tasks. Triggered after requests the app makes while open
 * (at most once a minute across all visitors, see claimUpkeep) and by the daily cron, so a deployment
 * with no worker host still works. When a worker runs, it does the same work and this stays harmless:
 * every step claims its rows atomically.
 */

const UPKEEP_KEY = "upkeep:last_run";
const MIN_INTERVAL_SECONDS = 55;
const SYNC_EVERY_HOURS = 6;
/** Stop starting new work after this long, leaving room in the function's time limit. */
const BUDGET_MS = 40_000;

/** True for the one caller that may run upkeep now; everyone else within the interval gets false. */
export async function claimUpkeep(minIntervalSeconds = MIN_INTERVAL_SECONDS): Promise<boolean> {
  const rows = await serviceDb().execute(sql`
    insert into app_settings (key, value, updated_at) values (${UPKEEP_KEY}, ${JSON.stringify({ at: new Date().toISOString() })}::jsonb, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()
      where app_settings.updated_at < now() - (${minIntervalSeconds} || ' seconds')::interval
    returning key`);
  return (rows as unknown as unknown[]).length > 0;
}

export type UpkeepResult = { posts: number; workflows: number; synced: number; teamTasks: number; bulkSteps?: number; clips?: { jobs: number; renders: number; pending: number }; ceoReviews?: number; errors: string[] };

/** `onlyUserId` limits publishing to one user's posts (tests share one database). */
export async function runUpkeep(opts: { onlyUserId?: string; clipBudgetMs?: number } = {}): Promise<UpkeepResult> {
  const started = Date.now();
  const left = () => BUDGET_MS - (Date.now() - started);
  const result: UpkeepResult = { posts: 0, workflows: 0, synced: 0, teamTasks: 0, errors: [] };
  const step = async (name: string, fn: () => Promise<void>) => {
    if (left() <= 0) return;
    try {
      await fn();
    } catch (err) {
      result.errors.push(`${name}: ${(err as Error).message}`);
      logger.error("upkeep step failed", { step: name, err: (err as Error).message });
    }
  };

  await step("publishing", async () => {
    for (const t of await findDueTargets(10, opts.onlyUserId)) {
      if (left() <= 0) break;
      const res = await processTarget(t.id, processModeFor(t));
      if (res.outcome !== "skipped") result.posts++;
    }
  });

  await step("automations", async () => {
    result.workflows = await dispatchScheduledWorkflows();
  });

  await step("analytics", async () => {
    const stale = new Date(Date.now() - SYNC_EVERY_HOURS * 3600_000);
    const conns = await serviceDb()
      .select({ id: schema.platformConnections.id, settings: schema.platformConnections.settings })
      .from(schema.platformConnections)
      .where(and(inArray(schema.platformConnections.status, ["active", "error"]), or(isNull(schema.platformConnections.lastSyncedAt), lt(schema.platformConnections.lastSyncedAt, stale))))
      .limit(5);
    for (const c of conns.filter((c) => autoSyncOn(c.settings))) {
      if (left() <= 0) break;
      try {
        await syncConnection(c.id);
        result.synced++;
      } catch (err) {
        // A failing account is marked on its own row; keep syncing the others.
        logger.warn("upkeep: analytics sync failed", { connectionId: c.id, err: (err as Error).message });
      }
    }
  });

  await step("team", async () => {
    // A team task takes a minute or two (write, review, maybe a redo). Functions get 300 s, so start at
    // most one, and only early in the run, so it can finish instead of being cut off halfway.
    result.teamTasks = Date.now() - started < 60_000 ? await runDueTeamTasks({ budgetMs: 1, max: 1 }) : 0;
  });

  // The CEO's daily review of the AI Team (cron only: one user per run, early, so it can finish).
  if (opts.clipBudgetMs) {
    await step("ceo", async () => {
      if (Date.now() - started < 60_000) result.ceoReviews = await runDueCeoReviews({ budgetMs: 1, max: 1 });
    });
  }

  // Bulk schedules from the Publishing Manager keep going with the page closed: one batch per run.
  if (!opts.onlyUserId) {
    await step("bulk", async () => {
      if (Date.now() - started < 90_000) result.bulkSteps = await stepAnyJob();
    });
  }

  // Clip jobs keep going with Clip Studio closed (daily cron only: FFmpeg work needs the whole function).
  if (opts.clipBudgetMs) {
    await step("clips", async () => {
      // The cron function has 300 s in all; leave a margin for the reply.
      const budget = Math.min(opts.clipBudgetMs!, 270_000 - (Date.now() - started));
      if (budget > 120_000) result.clips = await processClipWork({ budgetMs: budget });
    });
  }

  return result;
}

/** Run upkeep if no one else ran it in the last minute. Never throws. */
export async function maybeRunUpkeep(): Promise<UpkeepResult | null> {
  try {
    if (!(await claimUpkeep())) return null;
    return await runUpkeep();
  } catch (err) {
    logger.error("upkeep failed", { err: (err as Error).message });
    return null;
  }
}

/** Publish whatever is due right now (e.g. just after "Publish now"), without waiting for the next tick. */
export async function kickPublishing(): Promise<void> {
  try {
    const started = Date.now();
    for (const t of await findDueTargets(5)) {
      if (Date.now() - started > BUDGET_MS) break;
      await processTarget(t.id, processModeFor(t));
    }
  } catch (err) {
    logger.error("kickPublishing failed", { err: (err as Error).message });
  }
}
