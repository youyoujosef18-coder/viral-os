import { env } from "../../env";
import { ProviderError, http, readJson } from "../http";
import type { PublishInput, PublishOutcome } from "./types";

/**
 * TikTok through Upload-Post (upload-post.com). Its TikTok app is approved by TikTok, so videos can be
 * published publicly and on schedule while VIRAL OS's own TikTok app is still unaudited. The user
 * connects their TikTok account to a profile in Upload-Post's dashboard, and names that profile in the
 * account's settings here. VIRAL OS keeps the schedule and sends each video when it's due.
 *
 * API: POST /api/upload (multipart; video file or public URL, user, platform[]=tiktok, async_upload)
 * returns a request_id; GET /api/uploadposts/status?request_id= reports per-platform results.
 */
const API = "https://api.upload-post.com/api";

export const uploadPostConfigured = () => !!env().UPLOAD_POST_API_KEY;

type StatusResult = { platform?: string; success?: boolean; status?: string; message?: string; error_code?: string; post_url?: string; platform_post_id?: string; fallback_to_inbox?: boolean };
type StatusBody = { status?: string; results?: StatusResult[]; message?: string; error?: string };

function key() {
  const k = env().UPLOAD_POST_API_KEY;
  if (!k) throw new ProviderError("This TikTok account is set to post through Upload-Post, but no Upload-Post API key is saved. Add it in the owner console (Keys & integrations → TikTok).", { userAction: true, code: "upload_post_not_configured" });
  return k;
}

function apiError(status: number, body: { message?: string; error?: string } | null, context: string) {
  const msg = body?.message || body?.error || `HTTP ${status}`;
  return new ProviderError(`Upload-Post ${context}: ${msg}`, {
    status,
    code: "upload_post_error",
    retryable: status === 429 || status >= 500,
    userAction: status === 400 || status === 401 || status === 402 || status === 403 || status === 404,
  });
}

export async function uploadPostPublish(input: PublishInput, profile: string): Promise<PublishOutcome> {
  const ref = (input.uploadRef ?? {}) as { requestId?: string };
  if (ref.requestId) return uploadPostStatus(input, ref.requestId);
  if (!profile) throw new ProviderError("Name the Upload-Post profile for this TikTok account in Settings → Connections → Account settings.", { userAction: true, code: "upload_post_profile_missing" });

  const caption = [input.caption, input.hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ")].filter(Boolean).join(" ").slice(0, 2200);
  const form = new FormData();
  form.set("user", profile);
  form.append("platform[]", "tiktok");
  form.set("title", caption || input.title || "");
  form.set("privacy_level", input.privacy);
  form.set("disable_comment", String(Boolean(input.options.disableComment)));
  form.set("disable_duet", String(Boolean(input.options.disableDuet)));
  form.set("disable_stitch", String(Boolean(input.options.disableStitch)));
  form.set("is_aigc", String(Boolean(input.options.isAiGenerated)));
  form.set("async_upload", "true");
  // A short-lived link to the file lets Upload-Post fetch it directly; otherwise the file itself is sent.
  let url: string | null = null;
  try {
    url = await input.media.publicUrl(6 * 3600);
  } catch {
    url = null;
  }
  if (url && /^https:\/\//.test(url) && !/localhost|127\.0\.0\.1/.test(url)) form.set("video", url);
  else form.set("video", new Blob([new Uint8Array(await input.media.readAll())], { type: input.media.mimeType }), "video.mp4");

  const res = await http(`${API}/upload`, { method: "POST", headers: { Authorization: `Apikey ${key()}` }, body: form, timeoutMs: 10 * 60_000 });
  const body = await readJson<{ success?: boolean; request_id?: string; job_id?: string; message?: string; error?: string; results?: Record<string, StatusResult> }>(res);
  if (!res.ok || body?.success === false) throw apiError(res.status, body, "upload");
  const requestId = body?.request_id;
  if (!requestId) {
    // A synchronous answer already has the result.
    const r = body?.results?.tiktok;
    if (r) return outcomeFrom(r, {});
    throw new ProviderError("Upload-Post accepted the upload but returned no request id to follow.", { retryable: false, userAction: true });
  }
  const saved = { via: "upload-post", requestId };
  await input.saveUploadRef(saved);
  return { state: "processing", uploadRef: saved, message: "Sent to TikTok through Upload-Post; waiting for TikTok to publish it.", pollAfterMs: 20_000 };
}

export async function uploadPostStatus(input: PublishInput, requestId: string): Promise<PublishOutcome> {
  const res = await http(`${API}/uploadposts/status?request_id=${encodeURIComponent(requestId)}`, { headers: { Authorization: `Apikey ${key()}` } });
  const body = await readJson<StatusBody>(res);
  if (!res.ok) throw apiError(res.status, body, "status");
  const ref = { ...(input.uploadRef ?? {}), via: "upload-post", requestId, platformStatus: body?.status };
  const r = body?.results?.find((x) => !x.platform || x.platform === "tiktok");
  if (r && (r.success === true || r.success === false || r.status === "completed" || r.status === "failed" || r.status === "skipped")) return outcomeFrom(r, ref);
  if (body?.status === "failed") throw new ProviderError(`Upload-Post couldn't publish to TikTok: ${body.message ?? body.error ?? "unknown reason"}`, { userAction: true, code: "upload_post_failed" });
  return { state: "processing", uploadRef: ref, message: `Upload-Post status: ${body?.status ?? "processing"}`, pollAfterMs: 30_000 };
}

function outcomeFrom(r: StatusResult, ref: Record<string, unknown>): PublishOutcome {
  if (r.success === false || r.status === "failed" || r.status === "skipped") {
    throw new ProviderError(`Upload-Post couldn't publish to TikTok: ${r.message ?? r.error_code ?? r.status ?? "unknown reason"}`, {
      userAction: true,
      code: r.error_code ?? "upload_post_failed",
      retryable: r.status === "retryable",
    });
  }
  if (r.fallback_to_inbox) {
    return { state: "needs_user", uploadRef: ref, code: "tiktok_inbox", message: "TikTok sent this video to your TikTok inbox as a draft instead of posting it. Open the TikTok app, tap the notification and post it." };
  }
  return { state: "published", providerPostId: String(r.platform_post_id ?? ref.requestId ?? "upload-post"), url: r.post_url ?? null, uploadRef: ref, warnings: r.post_url ? [] : ["TikTok confirmed the post through Upload-Post; its link appears once TikTok finishes processing."] };
}
