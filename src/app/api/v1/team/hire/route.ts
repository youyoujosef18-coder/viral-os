import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { hireTeam } from "@/lib/services/team";

export const POST = route(async ({ req, user }) => {
  const { names } = await parseBody(req, z.object({ names: z.array(z.string().min(1).max(80)).min(1).max(20) }));
  return { hired: await hireTeam(user.id, names) };
});
