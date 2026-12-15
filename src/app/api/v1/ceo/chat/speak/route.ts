import { z } from "zod";
import { ownerRoute } from "@/lib/api/owner";
import { parseBody } from "@/lib/api/handler";
import { ultronSpeech } from "@/lib/services/ceo-voice";

const body = z.object({ text: z.string().trim().min(1).max(4000), lang: z.string().max(10).optional() });

/** The CEO's reply as MP3 in the Ultron voice (Azure Speech, or Edge read-aloud without a key). The browser adds the metallic layer. Owner only. */
export const POST = ownerRoute(
  async ({ req }) => {
    const { text, lang } = await parseBody(req, body);
    const { audio, voice, via } = await ultronSpeech(text, lang);
    return new Response(new Uint8Array(audio), { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "X-Voice": voice, "X-Voice-Via": via } });
  },
  { rateLimit: { bucket: "ceo-voice-out", limit: 400, windowSeconds: 3600 } },
);
