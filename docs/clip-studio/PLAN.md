# Clip Studio — integration plan

Scope: everything happens inside the existing Clip Studio section (`/clips`) of VIRAL OS. Auth, routing,
design system, database, storage and the rest of the app are reused as they are.

## What already exists (inspected 2026-12-15)

- **Frontend**: Next.js 16 app router, `src/app/(app)/clips/page.tsx` (job list, new job form for files and
  YouTube links, job view with signal chart, clip cards, clip editor, manual clips, attach original),
  `src/components/clips/clip-chat.tsx` (Clip Producer chat).
- **Backend**: route handlers under `src/app/api/v1/clips/**` with the shared `route()` wrapper (session
  auth, rate limits, JSON errors). Services: `src/lib/services/clipping.ts` (jobs, analysis, rendering),
  `youtube-clips.ts` (official-API YouTube clipping), `clip-assistant.ts` (chat agent).
- **Engine pieces**: `src/lib/clipping/` — `signals.ts` (FFmpeg loudness/silence/scene cuts),
  `transcript.ts` (SRT/VTT parsing, Whisper transcription), `candidates.ts` (windowing + scoring),
  `render.ts` (reframe, ASS captions, loudness normalisation), `youtube-moments.ts`.
- **Data**: Postgres via Drizzle with row-level security (`clip_jobs`, `clips`, `media_assets`), Supabase
  Storage with signed URLs, usage metering (`meteredFor`).
- **Queue**: BullMQ on Redis, consumed by `npm run worker` (Dockerfile.worker has FFmpeg).
- **Deployment**: Vercel (web + API, 300 s functions, daily cron). **No worker is deployed**, which is
  why clip jobs on the live site stay "Queued": nothing consumes them.

## Mapping the spec onto the existing app

| Spec entity | Existing / new |
|---|---|
| clip_projects | `content_projects` (jobs already carry `project_id`) |
| source_videos | `media_assets` (kind `video`) |
| processing_jobs | `clip_jobs` (+ `engine`, `cancelled` status) |
| clipping_engines | code registry `src/lib/clipping/engines` + health endpoint (no table needed) |
| generated_clips | `clips` |
| clip_transcriptions | `clip_jobs.transcript` (segments with timestamps, editable) |
| clip_templates | caption/render presets in `renderSettings` |
| export_history / user_processing_usage | `activity_log` + `usage_events` (existing metering) |

The spec suggests Python/FastAPI + Celery. The existing backend is TypeScript with BullMQ, which covers the
same needs (background jobs, retries, recovery, de-duplication through atomic claims), so it is reused
instead of adding a second stack. Python engines plug in as external services through adapters.

## Checkpoints

1. **Make processing run on the live site**: a processing step that runs inside Vercel functions with the
   bundled static FFmpeg (analysis, then one render per call, within the 300 s limit), driven by the Clip
   Studio page while it is open and by the daily cron; the worker keeps working where deployed.
   Cancellation of jobs.
2. **Engine adapters** with the spec's interface (validate_input, initialize, create_job, get_job_status,
   get_results, cancel_job, health_check): native, YouTube, OpenShorts (external HTTP); health endpoint.
3. **Studio features**: dashboard, duration/quantity/processing/selection presets, manual timestamps for
   files, direct-URL import with SSRF protection, ZIP export, free Whisper transcription through Groq,
   caption templates with a bundled font.
4. Later checkpoints: word-level karaoke captions and the transcript editor, watermark/logo, music,
   face-tracked reframing through an external engine, batch upload.

Each checkpoint: tests, lint, build, deploy, then a real job on the live site before calling it done.
