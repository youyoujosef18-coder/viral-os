import { route } from "@/lib/api/handler";
import { dismissClipPlan } from "@/lib/services/clip-assistant";

/** Don't carry out this plan. */
export const POST = route<{ id: string }>(async ({ user, params }) => dismissClipPlan(user.id, params.id));
