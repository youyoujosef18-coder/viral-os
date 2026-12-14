import { eq } from "drizzle-orm";
import { schema, withUser } from "../../db/client";
import { notFound } from "../../api/errors";
import type { EngineId, EngineJobStatus } from "./types";

/** Status and results come from Clip Studio's own tables for every engine. */
export async function jobStatusFromDb(userId: string, jobId: string): Promise<EngineJobStatus> {
  const [j] = await withUser(userId, (tx) => tx.select().from(schema.clipJobs).where(eq(schema.clipJobs.id, jobId)));
  if (!j) throw notFound("Clip job");
  return { id: j.id, engine: j.engine as EngineId, status: j.status, progress: j.progress, stage: j.stage, error: j.error };
}

export async function resultsFromDb(userId: string, jobId: string) {
  const rows = await withUser(userId, (tx) => tx.select().from(schema.clips).where(eq(schema.clips.jobId, jobId)).orderBy(schema.clips.rank));
  return rows.map(({ lockedAt: _l, ...c }) => (void _l, c));
}

export const now = () => new Date().toISOString();
