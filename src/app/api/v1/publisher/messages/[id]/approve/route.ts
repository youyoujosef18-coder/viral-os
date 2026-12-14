import { route } from "@/lib/api/handler";
import { approvePlan } from "@/lib/services/publisher";

/** Carry out the plan in this message (create, schedule, reschedule or cancel posts). */
export const POST = route<{ id: string }>(async ({ user, params }) => approvePlan(user.id, params.id));
