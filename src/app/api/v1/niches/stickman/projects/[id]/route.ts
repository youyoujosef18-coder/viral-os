import { route, readJson } from "@/lib/api/handler";
import { deleteStickmanProject, getStickmanProject, updateStickmanProject } from "@/lib/services/stickman";

export const GET = route<{ id: string }>(async ({ user, params }) => getStickmanProject(user.id, params.id));
export const PATCH = route<{ id: string }>(async ({ req, user, params }) => updateStickmanProject(user.id, params.id, await readJson(req)));
export const DELETE = route<{ id: string }>(async ({ user, params }) => deleteStickmanProject(user.id, params.id));
