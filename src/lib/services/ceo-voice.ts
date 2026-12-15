import { env } from "../env";
import { http } from "../providers/http";
import { ApiError, NotConfiguredError } from "../api/errors";

/**
 * The CEO's spoken voice, as in OpenUltron (github.com/codeWithNitish01/OpenUltron, ultron_voice.py):
 * Microsoft's Christopher neural voice, 12 Hz lower and 6% slower. The metallic layer (hollow ring,
 * doubled voice, low body, faint buzz) is added in the browser on top of this audio.
 * Synthesised through Azure Speech, Microsoft's official service (free F0 tier).
 */

export const ULTRON_DEFAULT_VOICE = "en-US-ChristopherNeural";
export const ULTRON_PITCH = "-12Hz";
export const ULTRON_RATE = "-6%";
const FRENCH_VOICE = "fr-FR-HenriNeural";
const ARABIC_VOICE = "ar-DZ-IsmaelNeural";
const MAX_CHARS = 1500;

export function isUltronVoiceConfigured() {
  const e = env();
  return !!(e.AZURE_SPEECH_KEY && e.AZURE_SPEECH_REGION);
}

/** Arabic script gets an Arabic voice; French (by the picked language or the words) a French one. */
export function ultronVoiceFor(text: string, lang?: string) {
  if (/[؀-ۿ]/.test(text)) return ARABIC_VOICE;
  const l = (lang ?? "").toLowerCase();
  if (l.startsWith("ar")) return ARABIC_VOICE;
  if (l.startsWith("fr") || (!l.startsWith("en") && /\b(je|vous|nous|est|les|une|pour|avec|équipe|très)\b/i.test(text) && /[éèàçêù]/i.test(text))) return FRENCH_VOICE;
  return env().ULTRON_VOICE || ULTRON_DEFAULT_VOICE;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export function ultronSsml(text: string, voice: string) {
  const locale = voice.split("-").slice(0, 2).join("-");
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}"><voice name="${esc(voice)}"><prosody pitch="${ULTRON_PITCH}" rate="${ULTRON_RATE}">${esc(text)}</prosody></voice></speak>`;
}

/** Text → MP3 in the Ultron voice. */
export async function ultronSpeech(rawText: string, lang?: string): Promise<{ audio: Buffer; voice: string }> {
  const e = env();
  if (!e.AZURE_SPEECH_KEY || !e.AZURE_SPEECH_REGION) {
    throw new NotConfiguredError("The Ultron voice", "Add a free Azure Speech key and region in the owner console (Keys → CEO voice).");
  }
  const text = rawText.replace(/https?:\/\/\S+/g, "").replace(/^\s*>\s?/gm, "").replace(/[*_#`|]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_CHARS);
  if (!text) throw new ApiError(400, "Nothing to say.", "empty");
  const voice = ultronVoiceFor(text, lang);
  const region = e.AZURE_SPEECH_REGION.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const res = await http(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": e.AZURE_SPEECH_KEY,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": "audio-24khz-96kbitrate-mono-mp3",
      "User-Agent": "VIRAL-OS",
    },
    body: ultronSsml(text, voice),
    timeoutMs: 25_000,
  });
  if (!res.ok) {
    const why = res.status === 401 || res.status === 403 ? "the Azure Speech key or region is wrong" : res.status === 429 ? "the Azure free tier's limit was reached for now" : `Azure Speech answered ${res.status}`;
    throw new ApiError(502, `The Ultron voice isn't available: ${why}.`, "voice_failed");
  }
  return { audio: Buffer.from(await res.arrayBuffer()), voice };
}
