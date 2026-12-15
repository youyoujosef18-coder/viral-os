import { z } from "zod";
import { route } from "@/lib/api/handler";
import { applyUpgrades } from "@/lib/services/ceo";

/** Apply the CEO's upgrade for one member (agentId) or, without it, for every member in the review. */
export const POST = route<{ id: string }>(async ({ req, user, params }) => {
  const { agentId } = z.object({ agentId: z.string().uuid().optional() }).parse(await req.json().catch(() => ({})));
  return applyUpgrades(user.id, params.id, agentId);
});
