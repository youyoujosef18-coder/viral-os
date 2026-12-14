import { route } from "@/lib/api/handler";
import { approveClipPlan } from "@/lib/services/clip-assistant";

/** Carry out the plan in this message (start clip jobs, edit, render, post or delete clips). */
export const POST = route<{ id: string }>(async ({ user, params }) => approveClipPlan(user.id, params.id));
