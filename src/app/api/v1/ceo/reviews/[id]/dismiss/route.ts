import { z } from "zod";
import { route } from "@/lib/api/handler";
import { dismissUpgrades } from "@/lib/services/ceo";

/** Dismiss the CEO's upgrade for one member (agentId) or, without it, for every member in the review. */
export const POST = route<{ id: string }>(async ({ req, user, params }) => {
  const { agentId } = z.object({ agentId: z.string().uuid().optional() }).parse(await req.json().catch(() => ({})));
  return dismissUpgrades(user.id, params.id, agentId);
});
