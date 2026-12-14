import { clipJobInputSchema, cancelClipJob, createClipJob } from "../../services/clipping";
import { ffmpegAvailable } from "../../services/analyzer";
import { isTranscriptionConfigured } from "../transcript";
import { jobStatusFromDb, now, resultsFromDb } from "./shared";
import type { ClipEngine } from "./types";

/** The built-in engine: FFmpeg signals + transcript + AI ranking + FFmpeg render, inside VIRAL OS. */
export const nativeEngine: ClipEngine = {
  id: "native",
  name: "VIRAL OS engine",
  kind: "builtin",
  sources: ["file"],
  capabilities: ["loudness, pause and scene-cut analysis", "Whisper transcription (OpenAI or Groq)", "sentence-aligned clip windows", "AI titles, hooks, captions, hashtags and score", "9:16 / 1:1 / 16:9 reframing (crop, blur, fit)", "burned-in caption templates incl. karaoke", "loudness normalisation"],
  validateInput: (raw) => clipJobInputSchema.parse(raw),
  initialize: () => ({ ready: true, reason: isTranscriptionConfigured() ? undefined : "Automatic transcription is off (add an OpenAI or free Groq key); captions from .srt/.vtt files still work." }),
  createJob: (userId, raw) => createClipJob(userId, raw),
  getJobStatus: jobStatusFromDb,
  getResults: resultsFromDb,
  cancelJob: async (userId, jobId) => void (await cancelClipJob(userId, jobId)),
  healthCheck: async () => {
    const ok = await ffmpegAvailable();
    return { ok, detail: ok ? "FFmpeg and FFprobe found" : "FFmpeg/FFprobe not found on this server", checkedAt: now() };
  },
};
