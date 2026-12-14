# Clip Studio — deployment and configuration

Clip Studio runs inside the existing VIRAL OS deployment. Nothing extra is required for the built-in
engine on Vercel.

## How processing runs

| Where | What runs it | Limits |
|---|---|---|
| Vercel (default) | `POST /api/v1/clips/process`, called in a loop by Clip Studio while it's open; the daily cron (`/api/cron/upkeep`) carries on with it closed | 300 s per call: one analysis, then renders while ≥100 s remain. Sources up to 450 MB and 90 minutes. Work cut off by the time limit is marked failed with the reason instead of looping. |
| Worker (optional) | `npm run worker` from `Dockerfile.worker` (FFmpeg installed), consuming the BullMQ `clips` queue | No time or size limit beyond the host's disk; jobs start immediately even with the app closed. Set `REDIS_URL`. |

Both paths use the same atomic claims in Postgres, so they can run side by side without doing a job twice.
FFmpeg/FFprobe on Vercel come from `@ffmpeg-installer` / `@ffprobe-installer` (see `next.config.ts`
`outputFileTracingIncludes`); caption fonts ship in `public/fonts` (DejaVu Sans, Anton, Montserrat; licences
alongside), so captions render the same everywhere, Arabic included.

## Environment variables

Existing variables (`DATABASE_URL`, storage, `REDIS_URL`, AI keys) are reused. Clip Studio adds or uses:

| Variable | Needed for | Notes |
|---|---|---|
| `OPENAI_API_KEY` or `GROQ_API_KEY` | Automatic transcription | Whisper. OpenAI is used when both are set; Groq's free tier uses `whisper-large-v3-turbo` (`GROQ_TRANSCRIBE_MODEL` to change). |
| any AI provider key | AI titles, hooks, captions, hashtags, scores, selection modes, Clip Producer chat | Without one, titles come from the transcript and ranking uses the measured score. |
| `YOUTUBE_API_KEY` | YouTube links | Or a connected YouTube channel. |
| `OPENSHORTS_URL`, `OPENSHORTS_API_KEY` | External OpenShorts engine | Optional. The URL must be reachable from the internet (Vercel calls it, and its webhook calls back to `APP_URL/api/hooks/openshorts`). |
| `APP_URL` | OpenShorts webhook address, signed media links | Already set. |

All of these can also be set in the app's owner console (Keys & integrations).

## Health and monitoring

- `GET /api/v1/clips/engines` — each engine's setup state and a live health check.
- `GET /api/health` — app health (existing).
- Job failures are stored on the job (`clip_jobs.error`), shown in Clip Studio and sent as notifications;
  server logs use the existing structured logger.

## Security notes

- Every Clip Studio route uses the app's session auth and row-level security; jobs, clips and media are
  per user. The OpenShorts webhook has no session and is authenticated by an HMAC signature with a
  per-job secret that is never sent to the browser.
- URL imports and OpenShorts downloads go through `src/lib/net/safe-fetch.ts`: https only (http only for
  the configured OpenShorts host), public IP addresses only (checked after DNS and on every redirect),
  no credentials in URLs, size and time caps. Platform pages (YouTube, TikTok, Instagram…) are refused
  because downloading from them breaks their terms.
- Media is served through signed, expiring links.
