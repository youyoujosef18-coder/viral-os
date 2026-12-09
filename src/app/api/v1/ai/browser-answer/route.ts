import { z } from "zod";
import { route, parseBody } from "@/lib/api/handler";
import { MAX_ANSWER_CHARS, saveBrowserAnswer } from "@/lib/services/browser-ai";

/** Stores what the on-device model wrote for a prompt the server handed to the browser. */
export const POST = route(
  async ({ req, user }) => {
    const b = await parseBody(req, z.object({ key: z.string().regex(/^[0-9a-f]{64}$/), text: z.string().min(1).max(MAX_ANSWER_CHARS), model: z.string().max(120).optional() }));
    await saveBrowserAnswer(user.id, b.key, b.text, b.model ?? null);
    return { ok: true };
  },
  { rateLimit: { bucket: "ai-browser", limit: 600, windowSeconds: 3600 } },
);
