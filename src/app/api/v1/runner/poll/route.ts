import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { ApiError } from "@/lib/api/errors";
import { authenticateRunner, pollRunner } from "@/lib/services/runner";

/** The runner checks in: it is marked online and gets waiting prompts and due team tasks. */
export const POST = route(
  async ({ req }) => {
    const b = await parseBody(req, z.object({ engine: z.string().max(80).optional() }));
    const auth = await authenticateRunner(req.headers.get("authorization")?.slice(7).trim() ?? "");
    if (!auth) throw new ApiError(403, "Only the VIRAL OS runner can poll.", "forbidden");
    return pollRunner(auth, b.engine ?? null);
  },
  { runner: true },
);
