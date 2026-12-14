import { route } from "@/lib/api/handler";
import { cancelClipJob } from "@/lib/services/clipping";

/** Stop a running clip job. */
export const POST = route<{ id: string }>(async ({ user, params }) => cancelClipJob(user.id, params.id));
