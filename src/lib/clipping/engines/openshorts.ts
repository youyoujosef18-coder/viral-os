import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../env";
import { schema, serviceDb, withUser } from "../../db/client";
import { storage } from "../../storage";
import { ApiError, badRequest, notFound } from "../../api/errors";
import { http, readJson } from "../../providers/http";
import { downloadPublicFile } from "../../net/safe-fetch";
import { notify } from "../../services/notifications";
import { logActivity } from "../../services/activity";
import { cancelClipJob } from "../../services/clipping";
import { renderSettingsSchema } from "../settings";
import { probe } from "../signals";
import { logger } from "../../logger";
import { jobStatusFromDb, now, resultsFromDb } from "./shared";
import type { ClipEngine } from "./types";

/**
 * OpenShorts (github.com/mutonby/openshorts, MIT core) as an external engine: face-tracked 9:16
 * reframing, split layouts for two speakers, AI-picked moments and burned-in captions, on the user's own
 * OpenShorts instance (Docker, ideally with an NVIDIA GPU) or a hosted account.
 *
 * Documented API used: POST {base}/api/process { url, acknowledged, webhook_url, webhook_secret } and one
 * signed POST to webhook_url when the job ends: { event: "job.completed", job_id, clips: [{ index, title,
 * video_url, download_url }] } with X-OpenShorts-Signature: sha256=<hmac-sha256(body)>.
 * The source is sent as a short-lived signed link to the user's own file in VIRAL OS storage.
 */

const inputSchema = z.object({ engine: z.literal("openshorts"), assetId: z.string().uuid(), projectId: z.string().uuid().nullable().optional() });

const base = () => env().OPENSHORTS_URL?.replace(/\/+$/, "") ?? "";
const authHeaders = (): Record<string, string> => (env().OPENSHORTS_API_KEY ? { Authorization: `Bearer ${env().OPENSHORTS_API_KEY}` } : {});
const MAX_CLIP_BYTES = 300 * 1024 * 1024;

export function openShortsWebhookUrl(jobId: string) {
  return `${env().APP_URL.replace(/\/+$/, "")}/api/hooks/openshorts?job=${jobId}`;
}

export const openShortsEngine: ClipEngine = {
  id: "openshorts",
  name: "OpenShorts (external)",
  kind: "external",
  sources: ["file"],
  capabilities: ["AI-picked viral moments with scores", "face tracking and active-speaker 9:16 reframing", "split layout for two speakers", "burned-in captions and hook overlays"],
  validateInput: (raw) => inputSchema.parse(raw),
  initialize: () => (base() ? { ready: true } : { ready: false, reason: "Set OPENSHORTS_URL in the owner console (Keys & integrations → Clip Studio) to the address of your OpenShorts backend." }),
  async createJob(userId, raw) {
    const input = inputSchema.parse(raw);
    const init = openShortsEngine.initialize();
    if (!init.ready) throw new ApiError(503, init.reason!, "not_configured", { integration: "OpenShorts" });
    const asset = await withUser(userId, async (tx) => (await tx.select().from(schema.mediaAssets).where(eq(schema.mediaAssets.id, input.assetId)))[0]);
    if (!asset) throw notFound("Source video");
    if (asset.kind !== "video") throw badRequest("Choose a video file to clip.");
    const secret = randomBytes(24).toString("hex");
    const [job] = await withUser(userId, (tx) =>
      tx
        .insert(schema.clipJobs)
        .values({ userId, sourceAssetId: asset.id, projectId: input.projectId ?? null, engine: "openshorts", engineRef: { secret }, status: "analyzing", progress: 10, stage: "Sending the video to OpenShorts", settings: { engine: "openshorts" }, source: { filename: asset.filename, duration: asset.durationSeconds } })
        .returning(),
    );
    try {
      const url = await storage().publicUrl(asset.storageKey, 24 * 3600);
      const res = await http(`${base()}/api/process`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ url, acknowledged: true, webhook_url: openShortsWebhookUrl(job.id), webhook_secret: secret }),
        timeoutMs: 60_000,
      });
      const body = await readJson<{ job_id?: string; id?: string; detail?: unknown; error?: string; message?: string }>(res);
      if (!res.ok) throw new Error(`OpenShorts answered ${res.status}: ${typeof body.detail === "string" ? body.detail : body.error ?? body.message ?? "no details"}`);
      const externalId = String(body.job_id ?? body.id ?? "");
      await serviceDb().update(schema.clipJobs).set({ engineRef: { secret, externalId }, stage: "OpenShorts is finding and rendering clips", progress: 20, updatedAt: new Date() }).where(eq(schema.clipJobs.id, job.id));
    } catch (err) {
      const message = (err as Error).message.slice(0, 500);
      await serviceDb().update(schema.clipJobs).set({ status: "failed", stage: "Failed", error: message, finishedAt: new Date(), updatedAt: new Date() }).where(eq(schema.clipJobs.id, job.id));
      throw new ApiError(502, `Couldn't start the OpenShorts job: ${message}`, "engine_error");
    }
    await logActivity(userId, { action: "clips.job_created", entityType: "clip_job", entityId: job.id, summary: `Sent "${asset.filename}" to OpenShorts` });
    return { id: job.id };
  },
  getJobStatus: jobStatusFromDb,
  getResults: resultsFromDb,
  // OpenShorts documents no cancel endpoint: the job stops here and a late result is ignored.
  cancelJob: async (userId, jobId) => void (await cancelClipJob(userId, jobId)),
  async healthCheck() {
    if (!base()) return { ok: false, detail: "OPENSHORTS_URL isn't set", checkedAt: now() };
    try {
      const res = await http(`${base()}/openapi.json`, { headers: authHeaders(), timeoutMs: 8_000 });
      const body = res.ok ? await readJson<{ paths?: Record<string, unknown> }>(res) : null;
      const ok = !!body?.paths && "/api/process" in body.paths;
      return { ok, detail: ok ? "OpenShorts API reachable" : `OpenShorts didn't answer as expected (HTTP ${res.status})`, checkedAt: now() };
    } catch (err) {
      return { ok: false, detail: `Can't reach OpenShorts: ${(err as Error).message}`, checkedAt: now() };
    }
  },
};

const webhookSchema = z.object({
  event: z.string(),
  job_id: z.union([z.string(), z.number()]).optional(),
  error: z.string().optional(),
  clips: z.array(z.object({ index: z.coerce.number().optional(), title: z.string().optional(), video_url: z.string().optional(), download_url: z.string().optional() })).default([]),
});

export function signOpenShorts(secret: string, body: string) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** The completion webhook from OpenShorts: verify the signature, then bring the clips into Clip Studio. */
export async function handleOpenShortsWebhook(jobId: string, rawBody: string, signature: string | null): Promise<{ status: number; message: string }> {
  const db = serviceDb();
  const [job] = await db.select().from(schema.clipJobs).where(and(eq(schema.clipJobs.id, jobId), eq(schema.clipJobs.engine, "openshorts")));
  if (!job) return { status: 404, message: "unknown job" };
  const secret = String((job.engineRef as { secret?: string } | null)?.secret ?? "");
  const expected = Buffer.from(signOpenShorts(secret, rawBody));
  const got = Buffer.from(signature ?? "");
  if (!secret || got.length !== expected.length || !timingSafeEqual(got, expected)) return { status: 401, message: "bad signature" };
  if (!["analyzing", "rendering", "queued"].includes(job.status)) return { status: 200, message: `ignored (job is ${job.status})` };

  let payload: z.infer<typeof webhookSchema>;
  try {
    payload = webhookSchema.parse(JSON.parse(rawBody));
  } catch {
    return { status: 400, message: "bad payload" };
  }
  const fail = async (message: string) => {
    await db.update(schema.clipJobs).set({ status: "failed", stage: "Failed", error: message.slice(0, 1000), finishedAt: new Date(), updatedAt: new Date() }).where(eq(schema.clipJobs.id, job.id));
    await notify(job.userId, { type: "error", title: "OpenShorts couldn't clip the video", body: message.slice(0, 300), link: `/clips?job=${job.id}` });
    return { status: 200, message: "failed" };
  };
  if (payload.event !== "job.completed") return fail(payload.error ?? `OpenShorts reported "${payload.event}".`);
  if (!payload.clips.length) return fail("OpenShorts finished without any clips.");

  const claimed = await db.update(schema.clipJobs).set({ status: "rendering", stage: `Importing ${payload.clips.length} clips from OpenShorts`, progress: 80, lockedAt: new Date(), updatedAt: new Date() }).where(and(eq(schema.clipJobs.id, job.id), inArray(schema.clipJobs.status, ["analyzing", "queued"]))).returning({ id: schema.clipJobs.id });
  if (!claimed.length) return { status: 200, message: "already importing" };

  const instanceHost = base() ? new URL(base()).host : null;
  const defaults = renderSettingsSchema.parse({});
  const dir = await mkdtemp(path.join(tmpdir(), "vos-os-"));
  let imported = 0;
  const errors: string[] = [];
  try {
    for (const [i, c] of payload.clips.entries()) {
      const link = c.download_url || c.video_url;
      if (!link) continue;
      try {
        const file = path.join(dir, `clip-${i}.mp4`);
        // A self-hosted OpenShorts may serve plain http on its own host; anything else must be public https.
        const got = await downloadPublicFile(new URL(link, base() || undefined).toString(), file, { maxBytes: MAX_CLIP_BYTES, timeoutMs: 120_000, headers: authHeaders(), allowHttpHost: instanceHost });
        const info = await probe(file).catch(() => null);
        const title = (c.title || `OpenShorts clip ${i + 1}`).slice(0, 120);
        const key = `${job.userId}/${new Date().toISOString().slice(0, 7)}/${randomUUID()}-openshorts-${i + 1}.mp4`;
        await storage().putFile(key, file, "video/mp4");
        const [asset] = await db.insert(schema.mediaAssets).values({ userId: job.userId, kind: "video", filename: `${title.replace(/[^\w-]+/g, "-").slice(0, 50) || "clip"}-${i + 1}.mp4`, mimeType: "video/mp4", sizeBytes: got.bytes, storageKey: key, width: info?.width ?? null, height: info?.height ?? null, durationSeconds: info?.duration ?? null, folder: "Clips", tags: ["clip", "openshorts"] }).returning();
        await db.insert(schema.clips).values({ userId: job.userId, jobId: job.id, rank: (c.index ?? i) + 1, startSec: 0, endSec: info?.duration ?? 0, title, caption: "", computedScore: 0, scoreBreakdown: {}, aiReason: "Chosen and rendered by OpenShorts.", status: "ready", renderSettings: defaults, assetId: asset.id, renderInfo: info ? { width: info.width, height: info.height, duration: Number(info.duration.toFixed(2)), reframe: "openshorts", captions: true } : null });
        imported++;
      } catch (err) {
        errors.push(`clip ${i + 1}: ${(err as Error).message}`);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (!imported) return fail(`None of the clips could be imported. ${errors.join("; ")}`);
  await db.update(schema.clipJobs).set({ status: "completed", stage: "Done", progress: 100, notes: errors.length ? [`Some clips couldn't be imported: ${errors.join("; ")}`] : [], finishedAt: new Date(), lockedAt: null, updatedAt: new Date() }).where(eq(schema.clipJobs.id, job.id));
  await notify(job.userId, { type: errors.length ? "warning" : "success", title: `${imported} clips ready from OpenShorts`, link: `/clips?job=${job.id}` });
  logger.info("openshorts import", { jobId: job.id, imported, errors: errors.length });
  return { status: 200, message: `imported ${imported}` };
}
