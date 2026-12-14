import { route } from "@/lib/api/handler";
import { revokeRunner } from "@/lib/services/runner";

/** Disconnect a computer: its token stops working at once. */
export const DELETE = route<{ id: string }>(async ({ user, params }) => revokeRunner(user.id, params.id));
