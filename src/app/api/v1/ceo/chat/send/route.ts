import { ownerRoute } from "@/lib/api/owner";
import { ceoChat } from "@/lib/services/ceo-chat";

/** Say something to the CEO (typed or spoken); it answers and may propose a plan to approve. Owner only. */
export const POST = ownerRoute(async ({ req, user }) => ceoChat(user.id, await req.json().catch(() => ({}))), {
  rateLimit: { bucket: "ceo-chat", limit: 120, windowSeconds: 3600 },
});
