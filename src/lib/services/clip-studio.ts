import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { zipSync, type Zippable } from "fflate";
import { schema, withUser } from "../db/client";
import { storage } from "../storage";
import { ApiError, badRequest, notFound } from "../api/errors";
import { downloadPublicFile } from "../net/safe-fetch";
import { buildStorageKey, sniffMime } from "./media";
import { probe } from "../clipping/signals";
import { ffmpegAvailable } from "./analyzer";
import { logActivity } from "./activity";

// ------------------------------------------------------------------ dashboard

/** Clip Studio's dashboard numbers, from the user's own jobs, clips and media. */
export async function clipStudioStats(userId: string) {
  return withUser(userId, async (tx) => {
    const [jobs] = await tx
      .select({
        total: sql<number>`count(*)::int`,
        processing: sql<number>`count(*) filter (where ${schema.clipJobs.status} in ('queued','analyzing','transcribing','scoring','rendering'))::int`,
        completed: sql<number>`count(*) filter (where ${schema.clipJobs.status} = 'completed')::int`,
        failed: sql<number>`count(*) filter (where ${schema.clipJobs.status} = 'failed')::int`,
        videos: sql<number>`count(distinct coalesce(${schema.clipJobs.sourceAssetId}::text, ${schema.clipJobs.youtubeVideoId}))::int`,
      })
      .from(schema.clipJobs);
    const [clips] = await tx
      .select({ total: sql<number>`count(*)::int`, rendered: sql<number>`count(*) filter (where ${schema.clips.status} = 'ready')::int` })
      .from(schema.clips);
    const [store] = await tx
      .select({ all: sql<number>`coalesce(sum(${schema.mediaAssets.sizeBytes}), 0)::float8`, clips: sql<number>`coalesce(sum(${schema.mediaAssets.sizeBytes}) filter (where ${schema.mediaAssets.folder} = 'Clips'), 0)::float8` })
      .from(schema.mediaAssets);
    const recent = await tx
      .select({ id: schema.activityLog.id, summary: schema.activityLog.summary, createdAt: schema.activityLog.createdAt, entityId: schema.activityLog.entityId, action: schema.activityLog.action })
      .from(schema.activityLog)
      .where(sql`${schema.activityLog.action} like 'clips.%'`)
      .orderBy(desc(schema.activityLog.createdAt))
      .limit(8);
    return {
      videosProcessed: jobs.videos,
      clipsGenerated: clips.total,
      clipsRendered: clips.rendered,
      jobsProcessing: jobs.processing,
      jobsCompleted: jobs.completed,
      jobsFailed: jobs.failed,
      storageBytes: Number(store.all),
      clipStorageBytes: Number(store.clips),
      recent,
    };
  });
}

// ------------------------------------------------------------------ import from a link

const PLATFORM_HOSTS = /(^|\.)(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|x\.com|twitter\.com|vimeo\.com|twitch\.tv)$/i;
const VIDEO_TYPES = new Set(["video/mp4", "video/quicktime", "video/webm", "video/x-m4v", "application/octet-stream", "binary/octet-stream", ""]);
/** Vercel functions have 512 MB of /tmp; elsewhere the media library's 1 GB limit applies. */
const maxImportBytes = () => (process.env.VERCEL ? 400 : 1024) * 1024 * 1024;

/**
 * Bring a video into the media library from a direct link to a file the user may use (their own storage,
 * a CDN, a client's share link). Platform pages (YouTube, TikTok, Instagram…) are refused: downloading
 * from them breaks their terms. YouTube links are clipped through YouTube's own player instead.
 */
export async function importVideoFromUrl(userId: string, rawUrl: string, opts: { folder?: string } = {}) {
  const trimmed = rawUrl.trim();
  let host = "";
  try {
    host = new URL(trimmed).hostname;
  } catch {
    throw badRequest("That isn't a valid link.");
  }
  if (PLATFORM_HOSTS.test(host)) {
    throw badRequest(/youtu/i.test(host) ? "YouTube videos aren't downloaded. Choose \"A YouTube link\" instead: clips play in YouTube's player, which YouTube's terms allow." : "Videos on social platforms can't be downloaded here: their terms don't allow it. Download your own video from the platform's export and upload the file.");
  }
  const dir = await mkdtemp(path.join(tmpdir(), "vos-import-"));
  try {
    const file = path.join(dir, "source");
    const got = await downloadPublicFile(trimmed, file, { maxBytes: maxImportBytes(), timeoutMs: 240_000, accept: (t) => t.startsWith("video/") || VIDEO_TYPES.has(t) });
    // Trust the file's bytes, not the server's label.
    const fh = await open(file, "r");
    const head = Buffer.alloc(64);
    await fh.read(head, 0, 64, 0);
    await fh.close();
    const mime = sniffMime(head);
    if (!mime || !mime.startsWith("video/")) throw new ApiError(415, "That link isn't an MP4, MOV or WebM video file.", "unsupported_type");
    let info: Awaited<ReturnType<typeof probe>> | null = null;
    if (await ffmpegAvailable()) {
      info = await probe(file).catch(() => null);
      if (info && !info.hasVideo) throw badRequest("That file has no video stream.");
    }
    const ext = mime === "video/webm" ? ".webm" : mime === "video/quicktime" ? ".mov" : ".mp4";
    const name = got.filename.replace(/\.[a-z0-9]{2,4}$/i, "") + ext;
    const { key, safeName } = buildStorageKey(userId, name);
    await storage().putFile(key, file, mime);
    const [row] = await withUser(userId, (tx) =>
      tx
        .insert(schema.mediaAssets)
        .values({ userId, kind: "video", filename: safeName, mimeType: mime, sizeBytes: got.bytes, storageKey: key, width: info?.width ?? null, height: info?.height ?? null, durationSeconds: info?.duration ?? null, folder: opts.folder || "Imported", tags: ["imported"] })
        .returning(),
    );
    await logActivity(userId, { action: "clips.video_imported", entityType: "media_asset", entityId: row.id, summary: `Imported "${safeName}" from a link` });
    return row;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ export

const MAX_ZIP_BYTES = 450 * 1024 * 1024;

/** All rendered clips of a job (and their thumbnails) in one ZIP. MP4s are stored, not recompressed. */
export async function zipJobClips(userId: string, jobId: string) {
  const { job, clips, assets } = await withUser(userId, async (tx) => {
    const [job] = await tx.select().from(schema.clipJobs).where(eq(schema.clipJobs.id, jobId));
    if (!job) throw notFound("Clip job");
    const clips = await tx.select().from(schema.clips).where(and(eq(schema.clips.jobId, jobId), eq(schema.clips.status, "ready"))).orderBy(schema.clips.rank);
    const ids = clips.flatMap((c) => [c.assetId, c.thumbnailAssetId]).filter((x): x is string => !!x);
    const assets = ids.length ? await tx.select().from(schema.mediaAssets).where(inArray(schema.mediaAssets.id, ids)) : [];
    return { job, clips, assets };
  });
  if (!clips.length) throw new ApiError(409, "This job has no rendered clips yet.", "nothing_to_export");
  const total = assets.reduce((a, x) => a + Number(x.sizeBytes ?? 0), 0);
  if (total > MAX_ZIP_BYTES) throw new ApiError(413, `These clips add up to ${(total / 1048576).toFixed(0)} MB, more than one ZIP can hold here (${MAX_ZIP_BYTES / 1048576} MB). Download them one by one.`, "too_large");
  const files: Zippable = {};
  const used = new Set<string>();
  for (const c of clips) {
    const base = `${String(c.rank).padStart(2, "0")}-${c.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "clip"}`;
    const name = used.has(base) ? `${base}-${c.id.slice(0, 4)}` : base;
    used.add(name);
    const video = assets.find((a) => a.id === c.assetId);
    if (video) files[`${name}.mp4`] = [new Uint8Array(await storage().get(video.storageKey)), { level: 0 }];
    const thumb = assets.find((a) => a.id === c.thumbnailAssetId);
    if (thumb) files[`${name}.jpg`] = [new Uint8Array(await storage().get(thumb.storageKey)), { level: 0 }];
    const meta = [`Title: ${c.title}`, c.hook ? `Hook: ${c.hook}` : "", c.caption ? `Caption: ${c.caption}` : "", c.hashtags.length ? `Hashtags: ${c.hashtags.map((h) => `#${h}`).join(" ")}` : "", `Source: ${c.startSec.toFixed(1)}s – ${c.endSec.toFixed(1)}s`].filter(Boolean).join("\n");
    files[`${name}.txt`] = [new TextEncoder().encode(meta + "\n"), { level: 6 }];
  }
  const zip = zipSync(files);
  const label = String((job.source as { filename?: string; title?: string } | null)?.filename ?? (job.source as { title?: string } | null)?.title ?? "clips")
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[^\w-]+/g, "-")
    .slice(0, 60);
  await logActivity(userId, { action: "clips.exported", entityType: "clip_job", entityId: jobId, summary: `Downloaded ${clips.length} clips as a ZIP` });
  return { zip, filename: `${label || "clips"}-clips.zip`, count: clips.length };
}
