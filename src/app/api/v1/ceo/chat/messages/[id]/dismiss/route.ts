import { ownerRoute } from "@/lib/api/owner";
import { dismissCeoPlan } from "@/lib/services/ceo-chat";

/** Turn down the CEO's plan in this message. Owner only. */
export const POST = ownerRoute<{ id: string }>(async ({ user, params }) => dismissCeoPlan(user.id, params.id));
