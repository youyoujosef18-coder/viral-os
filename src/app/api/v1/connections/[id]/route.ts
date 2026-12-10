import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { accountSettingsSchema } from "@/lib/account-settings";
import { disconnect, toPublicConnection, updateConnectionSettings } from "@/lib/services/connections";
import { logActivity } from "@/lib/services/activity";
import { notFound } from "@/lib/api/errors";

/** Save this account's own settings (nickname, posting defaults, pause, analytics options). */
export const PATCH = route<{ id: string }>(async ({ req, user, params }) => {
  const { settings } = await parseBody(req, z.object({ settings: accountSettingsSchema }));
  const row = await updateConnectionSettings(user.id, params.id, settings);
  if (!row) throw notFound("Connection");
  await logActivity(user.id, { action: "connection.settings_updated", entityType: "connection", entityId: params.id, summary: `Updated settings for ${row.accountName ?? "an account"}` });
  return toPublicConnection(row);
});

export const DELETE = route<{ id: string }>(async ({ user, params }) => {
  if (!(await disconnect(user.id, params.id))) throw notFound("Connection");
  await logActivity(user.id, { action: "connection.disconnected", entityType: "connection", entityId: params.id, summary: "Disconnected an account" });
  return { ok: true };
});
