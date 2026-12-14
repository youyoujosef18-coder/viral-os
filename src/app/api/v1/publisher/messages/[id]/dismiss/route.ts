import { route } from "@/lib/api/handler";
import { dismissPlan } from "@/lib/services/publisher";

/** Don't carry out this plan. */
export const POST = route<{ id: string }>(async ({ user, params }) => dismissPlan(user.id, params.id));
