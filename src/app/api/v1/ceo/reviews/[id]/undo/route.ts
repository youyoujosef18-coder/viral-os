import { z } from "zod";
import { route } from "@/lib/api/handler";
import { undoUpgrade } from "@/lib/services/ceo";

/** Put one member back to how they were before the CEO's applied upgrade. */
export const POST = route<{ id: string }>(async ({ req, user, params }) => {
  const { agentId } = z.object({ agentId: z.string().uuid() }).parse(await req.json().catch(() => ({})));
  return undoUpgrade(user.id, params.id, agentId);
});
