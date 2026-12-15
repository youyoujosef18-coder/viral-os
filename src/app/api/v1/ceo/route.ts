import { route } from "@/lib/api/handler";
import { ceoOffice, updateCeoSettings } from "@/lib/services/ceo";

/** The CEO office: settings, team levels and recent reviews. */
export const GET = route(async ({ user }) => ceoOffice(user.id));

/** Turn the CEO on/off, auto-apply upgrades, or change the directives every member follows. */
export const PATCH = route(async ({ req, user }) => updateCeoSettings(user.id, await req.json().catch(() => ({}))));
