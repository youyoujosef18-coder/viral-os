import { ownerRoute } from "@/lib/api/owner";
import { approveCeoPlan } from "@/lib/services/ceo-chat";

/** Carry out the CEO's plan in this message. Owner only. */
export const POST = ownerRoute<{ id: string }>(async ({ user, params }) => approveCeoPlan(user.id, params.id));
