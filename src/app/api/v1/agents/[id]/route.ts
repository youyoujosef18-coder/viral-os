import { eq } from "drizzle-orm";
import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { schema, withUser } from "@/lib/db/client";
import { notFound } from "@/lib/api/errors";
import { TEAM_SCHEDULES, nextRunFor } from "@/lib/services/team";

async function currentSchedule(userId: string, id: string) {
  const [a] = await withUser(userId, (tx) => tx.select({ schedule: schema.agents.schedule }).from(schema.agents).where(eq(schema.agents.id, id)));
  return a?.schedule ?? "manual";
}

const patch = z.object({ name: z.string().trim().min(1).max(80).optional(), role: z.string().max(60).optional(), instructions: z.string().trim().min(20).max(8000).optional(), outputFormat: z.enum(["markdown", "plain text", "bullet list", "JSON"]).optional(), temperature: z.number().min(0).max(1).optional(), enabled: z.boolean().optional(),
  // AI Team fields
  task: z.string().trim().min(10).max(4000).optional(),
  criteria: z.string().trim().max(2000).optional(),
  minScore: z.number().int().min(1).max(10).optional(),
  schedule: z.enum(TEAM_SCHEDULES).optional(),
});

export const PATCH = route<{ id: string }>(async ({ req, user, params }) => {
  const b = await parseBody(req, patch);
  // A new schedule starts counting from now; turning a member back on resumes their schedule.
  const timing = b.schedule !== undefined || b.enabled === true ? { nextRunAt: nextRunFor(b.schedule ?? (await currentSchedule(user.id, params.id))) } : {};
  const [row] = await withUser(user.id, (tx) => tx.update(schema.agents).set({ ...b, ...timing, updatedAt: new Date() }).where(eq(schema.agents.id, params.id)).returning());
  if (!row) throw notFound("Agent");
  return row;
});
export const DELETE = route<{ id: string }>(async ({ user, params }) => {
  const rows = await withUser(user.id, (tx) => tx.delete(schema.agents).where(eq(schema.agents.id, params.id)).returning());
  if (!rows.length) throw notFound("Agent");
  return { ok: true };
});
