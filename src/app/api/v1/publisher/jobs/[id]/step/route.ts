import { route } from "@/lib/api/handler";
import { stepJob } from "@/lib/services/publisher-bulk";

/** Do the next batch of a bulk schedule (write captions, or create and schedule posts). The page calls this while open. */
export const POST = route<{ id: string }>(async ({ user, params }) => stepJob(user.id, params.id));
