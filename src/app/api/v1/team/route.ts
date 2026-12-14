import { and, desc, eq, sql } from "drizzle-orm";
import { route } from "@/lib/api/handler";
import { schema, withUser } from "@/lib/db/client";
import { TEAM_TEMPLATES } from "@/lib/services/team";
import { getWorkingAIProviders } from "@/lib/providers/ai";
import { browserAIContext } from "@/lib/ai-context";
import { listRunners } from "@/lib/services/runner";

/** The AI team: members with their stats, the templates to hire from, approved results, and which AI does the work. */
export const GET = route(async ({ user }) => {
  const data = await withUser(user.id, async (tx) => {
    const members = await tx.select().from(schema.agents).where(eq(schema.agents.team, true)).orderBy(schema.agents.createdAt);
    const stats = await tx
      .select({
        agentId: schema.agentRuns.agentId,
        runs: sql<number>`count(*)::int`,
        approved: sql<number>`count(*) filter (where ${schema.agentRuns.approved})::int`,
      })
      .from(schema.agentRuns)
      .groupBy(schema.agentRuns.agentId);
    const last = await tx
      .selectDistinctOn([schema.agentRuns.agentId], { agentId: schema.agentRuns.agentId, score: schema.agentRuns.score, approved: schema.agentRuns.approved, createdAt: schema.agentRuns.createdAt })
      .from(schema.agentRuns)
      .orderBy(schema.agentRuns.agentId, desc(schema.agentRuns.createdAt));
    const results = await tx
      .select({ id: schema.agentRuns.id, agentId: schema.agentRuns.agentId, agentName: schema.agents.name, role: schema.agents.role, output: schema.agentRuns.output, score: schema.agentRuns.score, review: schema.agentRuns.review, provider: schema.agentRuns.provider, createdAt: schema.agentRuns.createdAt })
      .from(schema.agentRuns)
      .innerJoin(schema.agents, eq(schema.agents.id, schema.agentRuns.agentId))
      .where(and(eq(schema.agents.team, true), eq(schema.agentRuns.approved, true)))
      .orderBy(desc(schema.agentRuns.createdAt))
      .limit(40);
    return {
      members: members.map((m) => {
        const s = stats.find((x) => x.agentId === m.id);
        const l = last.find((x) => x.agentId === m.id);
        return { ...m, runs: s?.runs ?? 0, approvedRuns: s?.approved ?? 0, lastScore: l?.score ?? null, lastApproved: l?.approved ?? null };
      }),
      results,
    };
  });
  const { working, broken } = await getWorkingAIProviders();
  const runners = await listRunners(user.id);
  return {
    ...data,
    templates: TEAM_TEMPLATES,
    runners,
    ai: { server: working.map((p) => `${p.name}/${p.model}`), broken, onDevice: !!browserAIContext()?.capable, computer: runners.some((r) => r.online) },
  };
});
