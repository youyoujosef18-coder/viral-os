import { ownerRoute } from "@/lib/api/owner";
import { badRequest } from "@/lib/api/errors";
import { transcribeSpeech } from "@/lib/clipping/transcript";

const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = /^audio\/(webm|ogg|mp4|mpeg|mp3|wav|x-wav|aac|m4a|x-m4a)/i;

/**
 * Speech-to-text for the CEO chat's microphone in browsers without built-in speech recognition
 * (Firefox, some phones). Takes a short recording as multipart "audio", returns { text }. Owner only.
 */
export const POST = ownerRoute(
  async ({ req }) => {
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) throw badRequest('Send the recording as multipart/form-data with an "audio" field.');
    const form = await req.formData();
    const file = form.get("audio");
    if (!(file instanceof Blob) || file.size === 0) throw badRequest("The recording is empty.");
    if (file.size > MAX_BYTES) throw badRequest("Keep voice messages under about 5 minutes.");
    const mime = (file.type || "audio/webm").split(";")[0];
    if (!TYPES.test(mime)) throw badRequest(`Unsupported recording type ${mime}.`);
    const ext = mime.includes("mp4") || mime.includes("m4a") ? "m4a" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : mime.includes("mpeg") || mime.includes("mp3") ? "mp3" : "webm";
    const lang = String(form.get("language") ?? "").slice(0, 2).toLowerCase();
    const text = await transcribeSpeech(Buffer.from(await file.arrayBuffer()), `voice.${ext}`, mime, /^[a-z]{2}$/.test(lang) ? lang : undefined);
    return { text };
  },
  { rateLimit: { bucket: "ceo-voice", limit: 200, windowSeconds: 3600 } },
);
