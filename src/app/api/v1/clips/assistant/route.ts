import { route } from "@/lib/api/handler";
import { clearClipChat, ensureClipProducer, listClipMessages } from "@/lib/services/clip-assistant";

/** The Clip Producer (hired on first use) and the Clip Studio chat so far. */
export const GET = route(async ({ user }) => {
  const agent = await ensureClipProducer(user.id);
  return { agent: { id: agent.id, name: agent.name, enabled: agent.enabled }, messages: await listClipMessages(user.id) };
});

/** Start the conversation over. Clip jobs and clips stay as they are. */
export const DELETE = route(async ({ user }) => clearClipChat(user.id));
