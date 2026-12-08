import { z } from "zod";
import { ownerRoute } from "@/lib/api/owner";
import { parseBody } from "@/lib/api/handler";
import { getConfigView, saveConfig } from "@/lib/services/config";

/** Keys & integrations: owner only. Secret values are never returned, only whether they're set. */
export const GET = ownerRoute(async () => ({ fields: await getConfigView() }));

export const PUT = ownerRoute(async ({ req, user }) => {
  const { values } = await parseBody(req, z.object({ values: z.record(z.string(), z.string().max(4000).nullable()) }));
  if (!Object.keys(values).length) return { fields: await getConfigView() };
  return { fields: await saveConfig(user.id, values) };
});
