import { route } from "@/lib/api/handler";
import { setJobStatus } from "@/lib/services/publisher-bulk";

/** Stop a running bulk schedule. Posts already scheduled stay scheduled. */
export const POST = route<{ id: string }>(async ({ user, params }) => setJobStatus(user.id, params.id, "cancelled"));
