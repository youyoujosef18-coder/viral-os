import { route } from "@/lib/api/handler";
import { ApiError } from "@/lib/api/errors";
import { authenticateRunner, claimTeamTask } from "@/lib/services/runner";

/** The runner takes a scheduled team task so nothing else starts it. */
export const POST = route<{ id: string }>(
  async ({ req, params }) => {
    const auth = await authenticateRunner(req.headers.get("authorization")?.slice(7).trim() ?? "");
    if (!auth) throw new ApiError(403, "Only the VIRAL OS runner can claim tasks.", "forbidden");
    return claimTeamTask(auth, params.id);
  },
  { runner: true },
);
