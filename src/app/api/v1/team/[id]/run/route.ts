import { route } from "@/lib/api/handler";
import { runTeamTask } from "@/lib/services/team";

export const POST = route<{ id: string }>(async ({ user, params }) => runTeamTask(user.id, params.id, "manual"), {
  rateLimit: { bucket: "ai", limit: 120, windowSeconds: 3600 },
});
