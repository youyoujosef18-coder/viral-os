import { env } from "../../env";
import { cancelClipJob, createClipJob } from "../../services/clipping";
import { youtubeClipInputSchema } from "../../services/youtube-clips";
import { jobStatusFromDb, now, resultsFromDb } from "./shared";
import type { ClipEngine } from "./types";

/** YouTube links through YouTube's official API and embedded player (no downloading). */
export const youtubeEngine: ClipEngine = {
  id: "youtube",
  name: "YouTube (official API)",
  kind: "builtin",
  sources: ["youtube"],
  capabilities: ["moments from chapters, viewer timestamps and (own videos) retention", "clips play in YouTube's embedded player", "render real clips after attaching your original file"],
  validateInput: (raw) => youtubeClipInputSchema.parse(raw),
  // Reads public data with the YouTube Data API key, or with the user's connected YouTube channel.
  initialize: () => (env().YOUTUBE_API_KEY ? { ready: true } : { ready: true, reason: "No YouTube Data API key: links are read through your connected YouTube channel." }),
  createJob: (userId, raw) => createClipJob(userId, { ...(raw as object), source: "youtube" }),
  getJobStatus: jobStatusFromDb,
  getResults: resultsFromDb,
  cancelJob: async (userId, jobId) => void (await cancelClipJob(userId, jobId)),
  healthCheck: async () => {
    const key = !!env().YOUTUBE_API_KEY;
    return { ok: true, detail: key ? "YouTube Data API key set" : "No API key; uses a connected YouTube channel", checkedAt: now() };
  },
};
