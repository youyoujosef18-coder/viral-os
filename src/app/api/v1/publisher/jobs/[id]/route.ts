import { route } from "@/lib/api/handler";
import { getJob, publicJob } from "@/lib/services/publisher-bulk";

/** Progress of a bulk schedule. */
export const GET = route<{ id: string }>(async ({ user, params }) => publicJob(await getJob(user.id, params.id)));
