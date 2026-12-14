import { route } from "@/lib/api/handler";
import { chat } from "@/lib/services/publisher";

/** Send the Publishing Manager a command; it answers and may propose a plan to approve. */
export const POST = route(async ({ req, user }) => chat(user.id, await req.json().catch(() => ({}))), {
  rateLimit: { bucket: "publisher-chat", limit: 60, windowSeconds: 3600 },
});
