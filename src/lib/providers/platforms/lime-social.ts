import { env } from "../../env";
import { ProviderError, http, readJson } from "../http";
import type { PublishInput, PublishOutcome } from "./types";

/**
 * TikTok through Lime Social (limesocial.io). Its TikTok app publishes publicly, and its Free plan
 * includes API posting (up to 5 connected accounts), so public scheduled posts work at no cost while
 * VIRAL OS's own TikTok app is still unaudited. The user connects their TikTok account in Lime Social's
 * dashboard and enters that account's TikTok username in the account's settings here. VIRAL OS keeps
 * the schedule and sends each video when it's due.
 *
 * API (doc.limesocial.io): POST https://api.limesocial.io/v1/post with JSON { title, mediaUrl,
 * accounts: [{ platform: "tiktok", username, privacy_level, post_mode, ... }] } returns
 * data.request_id; GET /v1/status/{request_id} reports per-account results.
 */
const API = "https://api.limesocial.io/v1";

export const limeSocialConfigured = () => !!env().LIME_SOCIAL_API_KEY;

type LimeResult = { platform?: string; user?: string; username?: string; status?: string; success?: boolean; error?: string | { message?: string }; upload_timestamp?: string; post_url?: string; url?: string; post_id?: string };
type LimeError = { success?: boolean; error?: string | { code?: string; message?: string }; message?: string; details?: unknown };

function key() {
  const k = env().LIME_SOCIAL_API_KEY;
  if (!k) throw new ProviderError("This TikTok account is set to post through Lime Social, but no Lime Social API key is saved. Add it in the owner console (Keys & integrations → TikTok).", { userAction: true, code: "lime_social_not_configured" });
  return k;
}

const errText = (e: LimeError | null) => (typeof e?.error === "string" ? e.error : e?.error?.message) || e?.message || "";

function apiError(status: number, body: LimeError | null, context: string) {
  const hint =
    status === 401 ? " Check the Lime Social API key in the owner console." :
    status === 403 ? " Your Lime Social plan doesn't allow this platform." :
    status === 404 ? " No connected Lime Social account matches this TikTok username; connect it in Lime Social's dashboard and check the username in Account settings." :
    status === 402 ? " Your Lime Social plan limit was reached." : "";
  return new ProviderError(`Lime Social ${context}: ${errText(body) || `HTTP ${status}`}.${hint}`, {
    status,
    code: "lime_social_error",
    retryable: status === 429 || status >= 500,
    userAction: status === 400 || status === 401 || status === 402 || status === 403 || status === 404 || status === 422,
  });
}

/** The docs show the key both bare and as a Bearer token; send it bare and fall back to Bearer once on a 401. */
async function call(path: string, init: RequestInit & { timeoutMs?: number }) {
  const k = key();
  const go = (auth: string) => http(`${API}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: auth } });
  const res = await go(k);
  return res.status === 401 && !/^bearer /i.test(k) ? go(`Bearer ${k}`) : res;
}

export async function limeSocialPublish(input: PublishInput, username: string): Promise<PublishOutcome> {
  const ref = (input.uploadRef ?? {}) as { requestId?: string };
  if (ref.requestId) return limeSocialStatus(input, ref.requestId);
  const handle = username.trim().replace(/^@/, "");
  if (!handle) throw new ProviderError("Enter the TikTok username this account is connected with in Lime Social (Settings → Connections → Account settings).", { userAction: true, code: "lime_social_username_missing" });

  let url: string | null = null;
  try {
    url = await input.media.publicUrl(6 * 3600);
  } catch {
    url = null;
  }
  const publicLink = url && /^https:\/\//.test(url) && !/localhost|127\.0\.0\.1/.test(url) ? url : null;

  const caption = [input.caption, input.hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ")].filter(Boolean).join(" ").slice(0, 2200);
  const title = caption || input.title || " ";
  const accounts = [
    {
      platform: "tiktok",
      username: handle,
      privacy_level: input.privacy || "PUBLIC_TO_EVERYONE",
      post_mode: "DIRECT_POST",
      disable_comment: Boolean(input.options.disableComment),
      disable_duet: Boolean(input.options.disableDuet),
      disable_stitch: Boolean(input.options.disableStitch),
      is_aigc: Boolean(input.options.isAiGenerated),
    },
  ];
  let res: Response;
  if (publicLink) {
    // Lime Social fetches the video from a short-lived link.
    res = await call("/post", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, mediaUrl: publicLink, accounts }), timeoutMs: 5 * 60_000 });
  } else {
    // No public link (local storage): send the file itself (mp4/mov/avi, up to 100 MB).
    if (input.media.sizeBytes > 100 * 1024 * 1024) throw new ProviderError("Lime Social accepts uploaded files up to 100 MB, and this storage can't give it a public link for larger ones. Use the hosted storage (Vercel Blob / S3) or a smaller file.", { userAction: true, code: "lime_social_file_too_large" });
    const form = new FormData();
    form.set("title", title);
    form.set("accounts", JSON.stringify(accounts));
    form.set("mediaFile", new Blob([new Uint8Array(await input.media.readAll())], { type: input.media.mimeType }), "video.mp4");
    res = await call("/post", { method: "POST", body: form, timeoutMs: 10 * 60_000 });
  }
  const json = await readJson<LimeError & { data?: { request_id?: string; status?: string } }>(res);
  if (!res.ok || json?.success === false) throw apiError(res.status, json, "post");
  const requestId = json?.data?.request_id;
  if (!requestId) throw new ProviderError("Lime Social accepted the post but returned no request id to follow.", { userAction: true, code: "lime_social_error" });
  const saved = { via: "lime-social", requestId };
  await input.saveUploadRef(saved);
  return { state: "processing", uploadRef: saved, message: "Sent to TikTok through Lime Social; waiting for TikTok to publish it.", pollAfterMs: 20_000 };
}

export async function limeSocialStatus(input: PublishInput, requestId: string): Promise<PublishOutcome> {
  const res = await call(`/status/${encodeURIComponent(requestId)}`, { method: "GET" });
  const json = await readJson<LimeError & { data?: { status?: string; results?: LimeResult[] } }>(res);
  if (!res.ok || json?.success === false) throw apiError(res.status, json, "status");
  const status = String(json?.data?.status ?? "pending").toLowerCase();
  const ref = { ...(input.uploadRef ?? {}), via: "lime-social", requestId, platformStatus: status };
  const r = json?.data?.results?.find((x) => !x.platform || x.platform.toLowerCase() === "tiktok");
  const rs = String(r?.status ?? "").toLowerCase();
  if (r && (r.success === false || rs === "failed")) {
    const why = typeof r.error === "string" ? r.error : r.error?.message;
    throw new ProviderError(`Lime Social couldn't publish to TikTok: ${why || "unknown reason"}`, { userAction: true, code: "lime_social_failed" });
  }
  if (r && (r.success === true || rs === "completed")) {
    const link = r.post_url ?? r.url ?? null;
    return { state: "published", providerPostId: String(r.post_id ?? requestId), url: link, uploadRef: ref, warnings: link ? [] : ["TikTok confirmed the post through Lime Social. Its link appears on your TikTok profile once TikTok finishes processing."] };
  }
  if (status === "failed") throw new ProviderError(`Lime Social couldn't publish to TikTok: ${errText(json) || "unknown reason"}`, { userAction: true, code: "lime_social_failed" });
  return { state: "processing", uploadRef: ref, message: `Lime Social status: ${status}`, pollAfterMs: 20_000 };
}
