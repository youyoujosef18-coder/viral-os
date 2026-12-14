import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { createRunner, listRunners } from "@/lib/services/runner";

/** The computers connected to answer AI prompts. */
export const GET = route(async ({ user }) => ({ runners: await listRunners(user.id) }));

/** Connect a computer: returns its token once. */
export const POST = route(async ({ req, user }) => {
  const b = await parseBody(req, z.object({ name: z.string().max(60).default("My computer") }));
  return createRunner(user.id, b.name);
}, { rateLimit: { bucket: "runner-token", limit: 20, windowSeconds: 3600 } });
