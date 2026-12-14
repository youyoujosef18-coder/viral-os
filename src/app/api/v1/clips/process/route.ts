import { route } from "@/lib/api/handler";
import { processClipWork } from "@/lib/services/clipping";

/**
 * Run one step of the signed-in user's clip processing (analysis, then renders) within this call's time
 * limit. Clip Studio calls it repeatedly while it has work in progress, so jobs run without a separate
 * worker. Returns how much work is still waiting.
 */
export const POST = route(async ({ user }) => processClipWork({ userId: user.id, budgetMs: 240_000 }), {
  rateLimit: { bucket: "clips-process", limit: 600, windowSeconds: 3600 },
});
