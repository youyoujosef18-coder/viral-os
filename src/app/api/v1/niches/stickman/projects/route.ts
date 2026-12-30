import { route, readJson } from "@/lib/api/handler";
import { createStickmanProject, listStickmanProjects } from "@/lib/services/stickman";

export const GET = route(async ({ user }) => listStickmanProjects(user.id));

/** Direct a new stickman video: the AI director plans it with the module's rules for the chosen style. */
export const POST = route(async ({ req, user }) => createStickmanProject(user.id, await readJson(req)), { rateLimit: { bucket: "ai", limit: 120, windowSeconds: 3600 } });
