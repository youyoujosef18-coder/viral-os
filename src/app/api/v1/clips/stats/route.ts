import { route } from "@/lib/api/handler";
import { clipStudioStats } from "@/lib/services/clip-studio";

/** Clip Studio dashboard numbers for the signed-in user. */
export const GET = route(async ({ user }) => clipStudioStats(user.id));
