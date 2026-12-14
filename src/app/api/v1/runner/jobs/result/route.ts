import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { ApiError } from "@/lib/api/errors";
import { MAX_ANSWER_CHARS } from "@/lib/services/browser-ai";
import { authenticateRunner, finishRemoteJob } from "@/lib/services/runner";

/** The runner's answer to a queued prompt, or the reason it couldn't answer. */
export const POST = route(
  async ({ req }) => {
    const b = await parseBody(req, z.object({ key: z.string().regex(/^[0-9a-f]{64}$/), text: z.string().max(MAX_ANSWER_CHARS).optional(), model: z.string().max(100).optional(), error: z.string().max(2000).optional() }));
    const auth = await authenticateRunner(req.headers.get("authorization")?.slice(7).trim() ?? "");
    if (!auth) throw new ApiError(403, "Only the VIRAL OS runner can answer prompts.", "forbidden");
    return finishRemoteJob(auth, b.key, b);
  },
  { runner: true },
);
