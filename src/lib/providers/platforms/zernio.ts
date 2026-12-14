import { env } from "../../env";
import { ProviderError, http, readJson } from "../http";
import type { PublishInput, PublishOutcome } from "./types";

/**
 * TikTok through Zernio (zernio.com). Its TikTok connection is TikTok-approved, so videos publish
 * publicly; the first 2 connected accounts are free with unlimited posts and full API access. The user
 * connects their TikTok account in Zernio's dashboard and enters that account's username (or Zernio
 * account id) in the account's settings here. VIRAL OS keeps the schedule and sends each video when due.
 *
 * API (docs.zernio.com): Authorization: Bearer <key>. GET /accounts lists connected accounts;
 * POST /posts { content, mediaItems:[{type,url}], platforms:[{platform,accountId}], tiktokSettings,
 * publishNow } creates the post; GET /posts/{id} reports each destination's status and URL.
 */
const API = "https://zernio.com/api/v1";

export const zernioConfigured = () => !!env().ZERNIO_API_KEY;

type ZAccount = { id?: string; _id?: string; platform?: string; username?: string; displayName?: string | null; status?: string; isActive?: boolean };
type ZLeg = { platform?: string; accountId?: string | { _id?: string; id?: string }; status?: string; platformPostId?: string; platformPostUrl?: string; errorMessage?: string; error?: { message?: string } | string; platformError?: { message?: string } | string };
type ZPost = { id?: string; _id?: string; status?: string; platforms?: ZLeg[] };
type ZErr = { error?: string | { message?: string; code?: string }; message?: string };

function key() {
  const k = env().ZERNIO_API_KEY;
  if (!k) throw new ProviderError("This TikTok account is set to post through Zernio, but no Zernio API key is saved. Add it in the owner console (Keys & integrations → TikTok).", { userAction: true, code: "zernio_not_configured" });
  return k;
}

const errText = (e: ZErr | null) => (typeof e?.error === "string" ? e.error : e?.error?.message) || e?.message || "";
const legError = (l: ZLeg) =>
  l.errorMessage || (typeof l.error === "string" ? l.error : l.error?.message) || (typeof l.platformError === "string" ? l.platformError : l.platformError?.message) || "";

function apiError(status: number, body: ZErr | null, context: string) {
  const hint =
    status === 401 ? " Check the Zernio API key in the owner console." :
    status === 402 || status === 403 ? " Your Zernio plan doesn't allow this (the first 2 connected accounts are free)." :
    status === 429 ? " TikTok's or Zernio's daily posting limit for this account was reached; it will retry." : "";
  return new ProviderError(`Zernio ${context}: ${errText(body) || `HTTP ${status}`}.${hint}`, {
    status,
    code: status === 429 ? "zernio_rate_limited" : "zernio_error",
    retryable: status === 429 || status >= 500,
    userAction: status === 400 || status === 401 || status === 402 || status === 403 || status === 404 || status === 422,
  });
}

const call = (path: string, init: RequestInit & { timeoutMs?: number } = {}) =>
  http(`${API}${path}`, { ...init, headers: { Accept: "application/json", ...(init.headers as Record<string, string>), Authorization: `Bearer ${key()}` } });

/** Find the connected TikTok account by username (or take a Zernio account id as is). */
async function resolveAccount(handle: string): Promise<string> {
  const res = await call(`/accounts?platform=tiktok&limit=100`);
  const body = await readJson<ZErr & { accounts?: ZAccount[]; data?: ZAccount[] }>(res);
  if (!res.ok) throw apiError(res.status, body, "accounts");
  const list = (body.accounts ?? body.data ?? []).filter((a) => !a.platform || a.platform.toLowerCase() === "tiktok");
  const want = handle.toLowerCase();
  const hit = list.find((a) => (a.id ?? a._id) === handle) ?? list.find((a) => a.username?.replace(/^@/, "").toLowerCase() === want || a.displayName?.toLowerCase() === want);
  if (!hit) {
    const names = list.map((a) => a.username).filter(Boolean).join(", ");
    throw new ProviderError(`No TikTok account "${handle}" is connected in Zernio${names ? ` (connected: ${names})` : ""}. Connect it in Zernio's dashboard and check the username in Account settings.`, { userAction: true, code: "zernio_account_missing" });
  }
  return String(hit.id ?? hit._id);
}

export async function zernioPublish(input: PublishInput, username: string): Promise<PublishOutcome> {
  const ref = (input.uploadRef ?? {}) as { postId?: string; idemKey?: string };
  if (ref.postId) return zernioStatus(input, ref.postId);
  const handle = username.trim().replace(/^@/, "");
  if (!handle) throw new ProviderError("Enter the TikTok username this account is connected with in Zernio (Settings → Connections → Account settings).", { userAction: true, code: "zernio_username_missing" });

  let url: string | null = null;
  try {
    url = await input.media.publicUrl(6 * 3600);
  } catch {
    url = null;
  }
  if (!url || !/^https:\/\//.test(url) || /localhost|127\.0\.0\.1/.test(url)) {
    throw new ProviderError("Zernio fetches the video from a public https link, and this file storage can't give one. Use the hosted storage (Vercel Blob / S3) for media.", { userAction: true, code: "zernio_no_public_url" });
  }
  const accountId = await resolveAccount(handle);
  // The same key on a retry stops Zernio from creating the post twice if an answer got lost.
  const idemKey = ref.idemKey ?? `viralos-${crypto.randomUUID()}`;
  if (!ref.idemKey) await input.saveUploadRef({ via: "zernio", idemKey });
  const caption = [input.caption, input.hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ")].filter(Boolean).join(" ").slice(0, 2200);
  const body = {
    content: caption || input.title || "",
    mediaItems: [{ type: "video", url }],
    platforms: [{ platform: "tiktok", accountId }],
    tiktokSettings: {
      // TikTok's Business connection publishes videos publicly only.
      privacy_level: input.privacy || "PUBLIC_TO_EVERYONE",
      allow_comment: !input.options.disableComment,
      allow_duet: !input.options.disableDuet,
      allow_stitch: !input.options.disableStitch,
      // The user reviewed the post and chose to publish it in VIRAL OS.
      content_preview_confirmed: true,
      express_consent_given: true,
    },
    publishNow: true,
  };
  const res = await call("/posts", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey },
    body: JSON.stringify(body),
    timeoutMs: 5 * 60_000,
  });
  const json = await readJson<ZErr & { post?: ZPost } & ZPost>(res);
  if (!res.ok && res.status !== 207) throw apiError(res.status, json, "post");
  const post = json.post ?? json;
  const postId = post.id ?? post._id;
  if (!postId) throw new ProviderError("Zernio accepted the post but returned no post id to follow.", { userAction: true, code: "zernio_error" });
  const saved = { via: "zernio", postId: String(postId), idemKey };
  await input.saveUploadRef(saved);
  return settle(input, post, saved);
}

export async function zernioStatus(input: PublishInput, postId: string): Promise<PublishOutcome> {
  const res = await call(`/posts/${encodeURIComponent(postId)}`);
  const json = await readJson<ZErr & { post?: ZPost } & ZPost>(res);
  if (!res.ok) throw apiError(res.status, json, "status");
  return settle(input, json.post ?? json, { ...(input.uploadRef ?? {}), via: "zernio", postId });
}

/** A post TikTok refused for the daily limit is sent again as a new post on the next attempt. */
async function settle(input: PublishInput, post: ZPost, ref: Record<string, unknown>) {
  try {
    return outcomeFrom(post, ref);
  } catch (err) {
    if (err instanceof ProviderError && err.opts.code === "zernio_rate_limited") await input.saveUploadRef({ via: "zernio" });
    throw err;
  }
}

function outcomeFrom(post: ZPost, ref: Record<string, unknown>): PublishOutcome {
  const leg = post.platforms?.find((l) => !l.platform || l.platform.toLowerCase() === "tiktok");
  const status = String(leg?.status ?? post.status ?? "pending").toLowerCase();
  if (status === "published") {
    return { state: "published", providerPostId: String(leg?.platformPostId ?? ref.postId), url: leg?.platformPostUrl ?? null, uploadRef: ref, warnings: leg?.platformPostUrl ? [] : ["TikTok confirmed the post through Zernio; its link appears once TikTok finishes processing."] };
  }
  if (status === "failed" || status === "cancelled") {
    const why = (leg && legError(leg)) || "unknown reason";
    const tooMany = /too_many|rate|limit|429/i.test(why);
    throw new ProviderError(`Zernio couldn't publish to TikTok: ${why}`, { userAction: !tooMany, retryable: tooMany, code: tooMany ? "zernio_rate_limited" : "zernio_failed" });
  }
  return { state: "processing", uploadRef: { ...ref, platformStatus: status }, message: `Zernio status: ${status}`, pollAfterMs: 20_000 };
}
