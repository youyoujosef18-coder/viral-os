import { ownerRoute } from "@/lib/api/owner";
import { ceoChatSummary, clearCeoChat, listCeoMessages } from "@/lib/services/ceo-chat";
import { isTranscriptionConfigured } from "@/lib/clipping/transcript";
import { isUltronVoiceConfigured } from "@/lib/services/ceo-voice";

/** The owner's conversation with the CEO so far. Owner only. */
export const GET = ownerRoute(async ({ user }) => ({ ceo: await ceoChatSummary(user.id), serverTranscription: isTranscriptionConfigured(), ultronVoice: isUltronVoiceConfigured(), messages: await listCeoMessages(user.id) }));

/** Start the conversation over. Reviews, directives and the team stay as they are. */
export const DELETE = ownerRoute(async ({ user }) => clearCeoChat(user.id));
