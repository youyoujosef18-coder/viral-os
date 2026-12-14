import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { MAX_ANSWER_CHARS, saveBrowserAnswer } from "@/lib/services/browser-ai";
import { browserAIContext } from "@/lib/ai-context";
import { COMPUTER_PREFIX } from "@/lib/providers/ai";

/** Stores what the on-device model (or the user's connected computer) wrote for a prompt the server handed over. */
export const POST = route(
  async ({ req, user }) => {
    const b = await parseBody(req, z.object({ key: z.string().regex(/^[0-9a-f]{64}$/), text: z.string().min(1).max(MAX_ANSWER_CHARS), model: z.string().max(120).optional() }));
    const model = browserAIContext()?.runner ? `${COMPUTER_PREFIX}${b.model ?? "runner"}` : (b.model ?? null);
    await saveBrowserAnswer(user.id, b.key, b.text, model);
    return { ok: true };
  },
  { rateLimit: { bucket: "ai-browser", limit: 600, windowSeconds: 3600 }, runner: true },
);
