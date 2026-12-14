import { route } from "@/lib/api/handler";
import { clipChat } from "@/lib/services/clip-assistant";

/** Send the Clip Producer a command; it answers and may propose a plan to approve. */
export const POST = route(async ({ req, user }) => clipChat(user.id, await req.json().catch(() => ({}))), {
  rateLimit: { bucket: "clip-chat", limit: 60, windowSeconds: 3600 },
});
