import { route } from "@/lib/api/handler";
import { clearChat, ensurePublisher, listMessages } from "@/lib/services/publisher";

/** The Publishing Manager (hired on first use) and the chat so far. */
export const GET = route(async ({ user }) => {
  const agent = await ensurePublisher(user.id);
  return { agent: { id: agent.id, name: agent.name, enabled: agent.enabled }, messages: await listMessages(user.id) };
});

/** Start the conversation over. Posts already created stay as they are. */
export const DELETE = route(async ({ user }) => clearChat(user.id));
