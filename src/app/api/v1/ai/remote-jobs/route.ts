import { z } from "zod";
import { route, parseQuery } from "@/lib/api/handler";
import { remoteJobStatus } from "@/lib/services/runner";

/** Whether the user's computer has answered a queued prompt yet (the browser polls this while it waits). */
export const GET = route(async ({ req, user }) => {
  const { key } = parseQuery(req, z.object({ key: z.string().regex(/^[0-9a-f]{64}$/) }));
  return remoteJobStatus(user.id, key);
});
