import { route } from "@/lib/api/handler";
import { ApiError } from "@/lib/api/errors";
import { browserAIContext } from "@/lib/ai-context";
import { runTeamTask } from "@/lib/services/team";

/** The runner works on a scheduled team task it claimed (repeated after each prompt it answers). */
export const POST = route<{ id: string }>(
  async ({ user, params }) => {
    if (!browserAIContext()?.runner) throw new ApiError(403, "Only the VIRAL OS runner can run scheduled tasks.", "forbidden");
    return runTeamTask(user.id, params.id, "schedule");
  },
  { runner: true },
);
