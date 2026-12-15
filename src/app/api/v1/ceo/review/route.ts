import { route } from "@/lib/api/handler";
import { runCeoReview } from "@/lib/services/ceo";

/** Run the CEO's review of the team now (uses Claude on the user's computer when it's online). */
export const POST = route(async ({ user }) => runCeoReview(user.id, "manual"), { rateLimit: { bucket: "ceo-review", limit: 20, windowSeconds: 3600 } });
