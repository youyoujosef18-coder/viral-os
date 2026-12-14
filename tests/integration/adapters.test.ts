import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { setFetchForTests, ProviderError } from "@/lib/providers/http";
import { youtubeAdapter, YT_CHUNK_SIZE } from "@/lib/providers/platforms/youtube";
import { tiktokAdapter } from "@/lib/providers/platforms/tiktok";
import { instagramAdapter } from "@/lib/providers/platforms/instagram";
import type { MediaSource, PublishInput } from "@/lib/providers/platforms/types";
import { getValidAccessToken } from "@/lib/services/connections";
import { decryptSecret } from "@/lib/crypto";
import { schema, serviceDb } from "@/lib/db/client";
import { createConnection, createUser } from "../helpers";

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };

function mockFetch(handler: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  setFetchForTests(async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const call = { url: String(input), method: init?.method ?? "GET", headers, body: init?.body };
    calls.push(call);
    return handler(call);
  });
  return calls;
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function media(size: number, kind: "video" | "image" = "video", mimeType = "video/mp4"): MediaSource {
  const data = Buffer.alloc(size, 3);
  return { mimeType, sizeBytes: size, kind, readRange: async (s, e) => data.subarray(s, e + 1), readAll: async () => data, publicUrl: async () => "https://cdn.test/media.mp4" };
}

function input(over: Partial<PublishInput> = {}): PublishInput & { saved: Record<string, unknown>[] } {
  const saved: Record<string, unknown>[] = [];
  const base: PublishInput = {
    accessToken: "tok",
    account: { externalAccountId: "acct-1", metadata: { username: "creator" } },
    title: "Title",
    caption: "Caption",
    hashtags: ["a", "#b"],
    privacy: "private",
    options: {},
    media: media(100),
    thumbnail: null,
    uploadRef: null,
    saveUploadRef: async (r) => {
      saved.push(r);
      base.uploadRef = r;
    },
    ...over,
  };
  return Object.assign(base, { saved });
}

afterEach(() => setFetchForTests(null));

describe("YouTube adapter (resumable upload protocol)", () => {
  it("initiates, uploads in 256KiB-aligned chunks, and waits for processing", async () => {
    const size = YT_CHUNK_SIZE + 1000;
    let received = 0;
    const calls = mockFetch((c) => {
      if (c.url.includes("uploadType=resumable")) return new Response(null, { status: 200, headers: { location: "https://upload.test/session-1" } });
      if (c.url === "https://upload.test/session-1") {
        const len = Number(c.headers["content-length"]);
        received += len;
        if (received < size) return new Response(null, { status: 308, headers: { range: `bytes=0-${received - 1}` } });
        return json({ id: "vid123" }, 201);
      }
      if (c.url.includes("/videos?part=status")) return json({ items: [{ status: { uploadStatus: "uploaded" } }] });
      throw new Error(`unexpected ${c.url}`);
    });
    const inp = input({ media: media(size) });
    const out = await youtubeAdapter.publish(inp);
    expect(out.state).toBe("processing");
    const init = calls[0];
    expect(init.headers["x-upload-content-length"]).toBe(String(size));
    const metadata = JSON.parse(String(init.body));
    expect(metadata.status.privacyStatus).toBe("private");
    expect(metadata.snippet.description).toContain("#a #b");
    const puts = calls.filter((c) => c.url === "https://upload.test/session-1");
    expect(puts).toHaveLength(2);
    expect(puts[0].headers["content-range"]).toBe(`bytes 0-${YT_CHUNK_SIZE - 1}/${size}`);
    expect(YT_CHUNK_SIZE % (256 * 1024)).toBe(0);
    // Session URL was persisted before uploading bytes (resumability).
    expect(inp.saved[0]).toMatchObject({ sessionUrl: "https://upload.test/session-1" });
    expect(inp.saved.at(-1)).toMatchObject({ videoId: "vid123" });
  });

  it("resumes an interrupted upload from the server-reported offset", async () => {
    const size = 2 * YT_CHUNK_SIZE;
    const calls = mockFetch((c) => {
      if (c.headers["content-range"] === `bytes */${size}`) return new Response(null, { status: 308, headers: { range: `bytes=0-${YT_CHUNK_SIZE - 1}` } });
      if (c.url === "https://upload.test/s") return json({ id: "resumed" }, 200);
      if (c.url.includes("/videos?part=status")) return json({ items: [{ status: { uploadStatus: "processed", privacyStatus: "private" } }] });
      throw new Error(`unexpected ${c.url}`);
    });
    const out = await youtubeAdapter.publish(input({ media: media(size), uploadRef: { sessionUrl: "https://upload.test/s", offset: 0 } }));
    expect(out).toMatchObject({ state: "published", providerPostId: "resumed", url: "https://www.youtube.com/watch?v=resumed" });
    const dataPut = calls.find((c) => c.headers["content-range"]?.startsWith("bytes " + YT_CHUNK_SIZE));
    expect(dataPut).toBeTruthy();
    expect(calls.some((c) => c.url.includes("uploadType=resumable"))).toBe(false); // no new session → no duplicate video
  });

  it("is idempotent once a video id exists and classifies quota errors as retryable", async () => {
    mockFetch(() => json({ error: { code: 403, message: "quota", errors: [{ reason: "quotaExceeded" }] } }, 403));
    const err = await youtubeAdapter.publish(input({ uploadRef: { videoId: "v" } })).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.opts.retryable).toBe(true);
  });

  it("reports rejected videos as needing user action", async () => {
    mockFetch(() => json({ items: [{ status: { uploadStatus: "rejected", rejectionReason: "copyright" } }] }));
    const err = await youtubeAdapter.checkStatus(input({ uploadRef: { videoId: "v" } })).catch((e) => e);
    expect(err.opts.userAction).toBe(true);
    expect(err.message).toContain("copyright");
  });
});

describe("TikTok adapter (Content Posting API)", () => {
  it("connects with only user.info.basic fields and reads the @username from creator info", async () => {
    const calls = mockFetch((c) => {
      if (c.url.includes("/user/info/")) return json({ data: { user: { open_id: "oid-1", display_name: "Joe", avatar_url: "https://a.test/x.jpg" } }, error: { code: "ok" } });
      if (c.url.includes("/creator_info/")) return json({ data: { creator_username: "jooe424", privacy_level_options: ["SELF_ONLY"] }, error: { code: "ok" } });
      return json({}, 404);
    });
    const acct = await tiktokAdapter.fetchAccount("tok");
    const fields = new URL(calls[0].url).searchParams.get("fields")!.split(",");
    // Anything beyond user.info.basic (e.g. username → user.info.profile) makes TikTok reject the call.
    expect(fields.sort()).toEqual(["avatar_url", "display_name", "open_id"]);
    expect(acct).toMatchObject({ externalAccountId: "oid-1", name: "Joe", handle: "@jooe424", metadata: { username: "jooe424" } });
  });

  it("still connects when creator info isn't available", async () => {
    mockFetch((c) => {
      if (c.url.includes("/user/info/")) return json({ data: { user: { open_id: "oid-2", display_name: "Joe" } }, error: { code: "ok" } });
      return json({ error: { code: "scope_not_authorized", message: "nope" } }, 401);
    });
    const acct = await tiktokAdapter.fetchAccount("tok");
    expect(acct).toMatchObject({ externalAccountId: "oid-2", name: "Joe", metadata: {} });
    expect(acct.handle).toBeUndefined();
  });

  it("blocks non-private posts for unaudited apps as platform approval required", async () => {
    mockFetch(() => json({ data: { privacy_level_options: ["SELF_ONLY"] }, error: { code: "ok" } }));
    const err = await tiktokAdapter.publish(input({ privacy: "PUBLIC_TO_EVERYONE", options: { tiktokMode: "direct" } })).catch((e) => e);
    expect(err.opts.approvalRequired).toBe(true);
  });

  it("sends the video to the TikTok inbox as a draft when an unaudited app can't post to a public account", async () => {
    const calls = mockFetch((c) => {
      if (c.url.endsWith("/creator_info/query/")) return json({ data: { privacy_level_options: ["SELF_ONLY"], creator_username: "joe" }, error: { code: "ok" } });
      if (c.url.endsWith("/inbox/video/init/")) return json({ data: { publish_id: "v_inbox_1", upload_url: "https://open-upload.test/inbox" }, error: { code: "ok" } });
      if (c.url.endsWith("/publish/video/init/"))
        return json({ error: { code: "unaudited_client_can_only_post_to_private_accounts", message: "Please review our integration guidelines" } }, 403);
      if (c.url === "https://open-upload.test/inbox") return new Response(null, { status: 201 });
      if (c.url.endsWith("/status/fetch/")) return json({ data: { status: "SEND_TO_USER_INBOX" }, error: { code: "ok" } });
      throw new Error(`unexpected ${c.url}`);
    });
    const inp = input({ privacy: "SELF_ONLY" });
    const first = await tiktokAdapter.publish(inp);
    expect(first).toMatchObject({ state: "processing", uploadRef: { publishId: "v_inbox_1", uploaded: true, mode: "inbox" } });
    const inboxInit = JSON.parse(String(calls.find((c) => c.url.endsWith("/inbox/video/init/"))!.body));
    expect(inboxInit).toEqual({ source_info: { source: "FILE_UPLOAD", video_size: 100, chunk_size: 100, total_chunk_count: 1 } });
    const after = await tiktokAdapter.checkStatus(input({ uploadRef: first.uploadRef }));
    expect(after).toMatchObject({ state: "needs_user", code: "tiktok_inbox" });
    // Once the creator posts the draft in the app, checking again confirms it.
    mockFetch(() => json({ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: [99] }, error: { code: "ok" } }));
    expect(await tiktokAdapter.checkStatus(input({ uploadRef: first.uploadRef }))).toMatchObject({ state: "published" });
  });

  it("uses the inbox straight away when the account is set to drafts", async () => {
    const calls = mockFetch((c) => {
      if (c.url.endsWith("/inbox/video/init/")) return json({ data: { publish_id: "v_inbox_2", upload_url: "https://open-upload.test/i2" }, error: { code: "ok" } });
      if (c.url === "https://open-upload.test/i2") return new Response(null, { status: 201 });
      throw new Error(`unexpected ${c.url}`);
    });
    await tiktokAdapter.publish(input({ privacy: "SELF_ONLY", options: { tiktokMode: "inbox" } }));
    expect(calls.some((c) => c.url.endsWith("/publish/video/init/") || c.url.endsWith("/creator_info/query/"))).toBe(false);
  });

  it("inits FILE_UPLOAD, PUTs chunks, then confirms via status fetch", async () => {
    const calls = mockFetch((c) => {
      if (c.url.endsWith("/creator_info/query/")) return json({ data: { privacy_level_options: ["SELF_ONLY", "PUBLIC_TO_EVERYONE"] }, error: { code: "ok" } });
      if (c.url.endsWith("/video/init/")) return json({ data: { publish_id: "p_1", upload_url: "https://open-upload.test/u" }, error: { code: "ok" } });
      if (c.url === "https://open-upload.test/u") return new Response(null, { status: 201 });
      if (c.url.endsWith("/status/fetch/")) return json({ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: [7712345] }, error: { code: "ok" } });
      throw new Error(`unexpected ${c.url}`);
    });
    const inp = input({ privacy: "SELF_ONLY" });
    const first = await tiktokAdapter.publish(inp);
    expect(first.state).toBe("processing");
    const init = JSON.parse(String(calls.find((c) => c.url.endsWith("/video/init/"))!.body));
    expect(init.source_info).toEqual({ source: "FILE_UPLOAD", video_size: 100, chunk_size: 100, total_chunk_count: 1 });
    expect(init.post_info.privacy_level).toBe("SELF_ONLY");
    expect(calls.find((c) => c.url === "https://open-upload.test/u")!.headers["content-range"]).toBe("bytes 0-99/100");
    const done = await tiktokAdapter.checkStatus(inp);
    expect(done).toMatchObject({ state: "published", providerPostId: "7712345", url: "https://www.tiktok.com/@creator/video/7712345" });
  });

  it("surfaces FAILED status with the fail reason", async () => {
    mockFetch(() => json({ data: { status: "FAILED", fail_reason: "file_format_check_failed" }, error: { code: "ok" } }));
    const err = await tiktokAdapter.checkStatus(input({ uploadRef: { publishId: "p", uploaded: true } })).catch((e) => e);
    expect(err.message).toContain("file_format_check_failed");
  });
});

describe("Instagram adapter (container → status → media_publish)", () => {
  it("creates a REELS container from a public URL and publishes exactly once", async () => {
    let status = "IN_PROGRESS";
    const calls = mockFetch((c) => {
      if (c.url.includes("/acct-1/media?")) return json({ id: "container-9" });
      if (c.url.includes("/container-9?")) return json({ status_code: status });
      if (c.url.includes("/media_publish?")) return json({ id: "media-77" });
      if (c.url.includes("/media-77?")) return json({ permalink: "https://www.instagram.com/reel/xyz/" });
      throw new Error(`unexpected ${c.url}`);
    });
    const inp = input();
    const created = await instagramAdapter.publish(inp);
    expect(created.state).toBe("processing");
    const create = new URL(calls[0].url);
    expect(create.searchParams.get("media_type")).toBe("REELS");
    expect(create.searchParams.get("video_url")).toBe("https://cdn.test/media.mp4");
    expect(create.searchParams.get("caption")).toContain("#a #b");
    expect(await instagramAdapter.checkStatus(inp)).toMatchObject({ state: "processing" });
    status = "FINISHED";
    const done = await instagramAdapter.checkStatus(inp);
    expect(done).toMatchObject({ state: "published", providerPostId: "media-77", url: "https://www.instagram.com/reel/xyz/" });
    // A repeated check after publish must not publish again.
    await instagramAdapter.checkStatus(inp);
    expect(calls.filter((c) => c.url.includes("/media_publish?"))).toHaveLength(1);
  });
});

describe("token management", () => {
  it("refreshes expiring tokens and stores the new token encrypted", async () => {
    const user = await createUser();
    const conn = await createConnection(user.id, "youtube", 60_000); // expires in 1 minute
    mockFetch((c) => {
      expect(c.url).toBe("https://oauth2.googleapis.com/token");
      expect(String(c.body)).toContain("grant_type=refresh_token");
      return json({ access_token: "new-access", expires_in: 3600, scope: "a b" });
    });
    expect(await getValidAccessToken(conn)).toBe("new-access");
    const [row] = await serviceDb().select().from(schema.platformConnections).where(eq(schema.platformConnections.id, conn.id));
    expect(decryptSecret(row.accessTokenEnc)).toBe("new-access");
    expect(decryptSecret(row.refreshTokenEnc!)).toBe("refresh-456"); // Google omits refresh_token on refresh; keep the old one
  });

  it("refreshes once when two jobs need a new token at the same time (rotating refresh tokens)", async () => {
    const user = await createUser();
    const conn = await createConnection(user.id, "tiktok", 60_000);
    let valid = "refresh-456";
    let n = 0;
    mockFetch(async (c) => {
      const used = new URLSearchParams(String(c.body)).get("refresh_token");
      await new Promise((r) => setTimeout(r, 50));
      if (used !== valid) return json({ error: "invalid_grant", error_description: "refresh token already used" }, 400);
      n++;
      valid = `refresh-rotated-${n}`;
      return json({ access_token: `access-${n}`, refresh_token: valid, expires_in: 86400, refresh_expires_in: 31536000, open_id: "o", scope: "s" });
    });
    const tokens = await Promise.all([getValidAccessToken(conn), getValidAccessToken(conn), getValidAccessToken(conn)]);
    expect(n).toBe(1);
    expect(new Set(tokens)).toEqual(new Set(["access-1"]));
    const [row] = await serviceDb().select().from(schema.platformConnections).where(eq(schema.platformConnections.id, conn.id));
    expect(row.status).toBe("active");
    expect(decryptSecret(row.refreshTokenEnc!)).toBe("refresh-rotated-1");
  });

  it("proactive refresh window renews a token that is valid but expiring within it", async () => {
    const user = await createUser();
    const conn = await createConnection(user.id, "youtube", 3 * 3600_000);
    let n = 0;
    mockFetch(() => (n++, json({ access_token: "renewed", expires_in: 3600, scope: "a" })));
    expect(await getValidAccessToken(conn)).toBe("access-123");
    expect(n).toBe(0);
    expect(await getValidAccessToken(conn, { refreshWithinMs: 24 * 3600_000 })).toBe("renewed");
    expect(n).toBe(1);
  });

  it("marks the connection for re-auth on invalid_grant and notifies the user", async () => {
    const user = await createUser();
    const conn = await createConnection(user.id, "youtube", -1000);
    mockFetch(() => json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400));
    await expect(getValidAccessToken(conn)).rejects.toThrow(/revoked/);
    const [row] = await serviceDb().select().from(schema.platformConnections).where(eq(schema.platformConnections.id, conn.id));
    expect(row.status).toBe("requires_reauth");
    const notes = await serviceDb().select().from(schema.notifications).where(eq(schema.notifications.userId, user.id));
    expect(notes[0].title).toMatch(/reconnected/);
  });
});

describe("TikTok through Upload-Post", () => {
  it("sends the video link with the caption, hashtags and visibility, then confirms from the status endpoint", async () => {
    const { resetEnvCache } = await import("@/lib/env");
    const { uploadPostPublish } = await import("@/lib/providers/platforms/upload-post");
    const prev = process.env.UPLOAD_POST_API_KEY;
    process.env.UPLOAD_POST_API_KEY = "up-key";
    resetEnvCache();
    try {
      let status = { status: "processing", results: [{ platform: "tiktok", status: "processing" }] } as Record<string, unknown>;
      const calls = mockFetch((c) => {
        if (c.url.endsWith("/api/upload")) return json({ success: true, request_id: "req_1" });
        if (c.url.includes("/api/uploadposts/status?request_id=req_1")) return json(status);
        throw new Error(`unexpected ${c.url}`);
      });
      const inp = input({ privacy: "PUBLIC_TO_EVERYONE", options: { disableDuet: true } });
      const first = await uploadPostPublish(inp, "joe");
      expect(first).toMatchObject({ state: "processing", uploadRef: { via: "upload-post", requestId: "req_1" } });
      const up = calls[0];
      expect(up.headers.authorization).toBe("Apikey up-key");
      const form = up.body as FormData;
      expect(form.get("user")).toBe("joe");
      expect(form.getAll("platform[]")).toEqual(["tiktok"]);
      expect(form.get("title")).toBe("Caption #a #b");
      expect(form.get("privacy_level")).toBe("PUBLIC_TO_EVERYONE");
      expect(form.get("disable_duet")).toBe("true");
      expect(form.get("video")).toBe("https://cdn.test/media.mp4");
      // Still processing, then published.
      expect((await uploadPostPublish(inp, "joe")).state).toBe("processing");
      status = { status: "completed", results: [{ platform: "tiktok", success: true, post_url: "https://www.tiktok.com/@joe/video/123", platform_post_id: "123" }] };
      expect(await uploadPostPublish(inp, "joe")).toMatchObject({ state: "published", providerPostId: "123", url: "https://www.tiktok.com/@joe/video/123" });
      // Only one upload was sent.
      expect(calls.filter((c) => c.url.endsWith("/api/upload"))).toHaveLength(1);
    } finally {
      process.env.UPLOAD_POST_API_KEY = prev;
      resetEnvCache();
    }
  });

  it("reports a failed post and a missing key or profile as needing the user", async () => {
    const { resetEnvCache } = await import("@/lib/env");
    const { uploadPostPublish } = await import("@/lib/providers/platforms/upload-post");
    const prev = process.env.UPLOAD_POST_API_KEY;
    delete process.env.UPLOAD_POST_API_KEY;
    resetEnvCache();
    try {
      expect(await uploadPostPublish(input(), "joe").catch((e) => e.opts)).toMatchObject({ userAction: true, code: "upload_post_not_configured" });
      process.env.UPLOAD_POST_API_KEY = "k";
      resetEnvCache();
      expect(await uploadPostPublish(input(), "").catch((e) => e.opts)).toMatchObject({ userAction: true, code: "upload_post_profile_missing" });
      mockFetch(() => json({ status: "completed", results: [{ platform: "tiktok", success: false, message: "tiktok_privacy_unavailable" }] }));
      const err = await uploadPostPublish(input({ uploadRef: { via: "upload-post", requestId: "r" } }), "joe").catch((e) => e);
      expect(err.message).toContain("tiktok_privacy_unavailable");
    } finally {
      process.env.UPLOAD_POST_API_KEY = prev;
      resetEnvCache();
    }
  });
});

describe("TikTok through Lime Social", () => {
  it("sends the video link with caption, hashtags and visibility, then confirms from the status endpoint", async () => {
    const { resetEnvCache } = await import("@/lib/env");
    const { limeSocialPublish } = await import("@/lib/providers/platforms/lime-social");
    const prev = process.env.LIME_SOCIAL_API_KEY;
    process.env.LIME_SOCIAL_API_KEY = "lime-key";
    resetEnvCache();
    try {
      let status = { success: true, data: { request_id: "job_1", status: "Processing", results: [{ platform: "tiktok", user: "joe", status: "pending" }] } } as Record<string, unknown>;
      const calls = mockFetch((c) => {
        if (c.url === "https://api.limesocial.io/v1/post") return json({ success: true, data: { request_id: "job_1", status: "pending", total_platforms: 1 } }, 201);
        if (c.url === "https://api.limesocial.io/v1/status/job_1") return json(status);
        throw new Error(`unexpected ${c.url}`);
      });
      const inp = input({ privacy: "PUBLIC_TO_EVERYONE", options: { disableDuet: true } });
      const first = await limeSocialPublish(inp, "@joe");
      expect(first).toMatchObject({ state: "processing", uploadRef: { via: "lime-social", requestId: "job_1" } });
      expect(calls[0].headers.authorization).toBe("lime-key");
      const body = JSON.parse(String(calls[0].body));
      expect(body).toMatchObject({ title: "Caption #a #b", mediaUrl: "https://cdn.test/media.mp4", accounts: [{ platform: "tiktok", username: "joe", privacy_level: "PUBLIC_TO_EVERYONE", post_mode: "DIRECT_POST", disable_duet: true }] });
      expect((await limeSocialPublish(inp, "joe")).state).toBe("processing");
      status = { success: true, data: { request_id: "job_1", status: "Completed", results: [{ platform: "tiktok", user: "joe", status: "completed", success: true }] } };
      expect(await limeSocialPublish(inp, "joe")).toMatchObject({ state: "published", providerPostId: "job_1" });
      expect(calls.filter((c) => c.url.endsWith("/v1/post"))).toHaveLength(1);
    } finally {
      process.env.LIME_SOCIAL_API_KEY = prev;
      resetEnvCache();
    }
  });

  it("retries with a Bearer key on 401 and reports failures and missing setup as needing the user", async () => {
    const { resetEnvCache } = await import("@/lib/env");
    const { limeSocialPublish } = await import("@/lib/providers/platforms/lime-social");
    const prev = process.env.LIME_SOCIAL_API_KEY;
    delete process.env.LIME_SOCIAL_API_KEY;
    resetEnvCache();
    try {
      expect(await limeSocialPublish(input(), "joe").catch((e) => e.opts)).toMatchObject({ userAction: true, code: "lime_social_not_configured" });
      process.env.LIME_SOCIAL_API_KEY = "k";
      resetEnvCache();
      expect(await limeSocialPublish(input(), " ").catch((e) => e.opts)).toMatchObject({ userAction: true, code: "lime_social_username_missing" });
      const calls = mockFetch((c) => (c.headers.authorization === "Bearer k" ? json({ success: true, data: { request_id: "j2" } }, 201) : json({ success: false, error: { code: "unauthorized", message: "Invalid token" } }, 401)));
      expect(await limeSocialPublish(input(), "joe")).toMatchObject({ state: "processing", uploadRef: { requestId: "j2" } });
      expect(calls.map((c) => c.headers.authorization)).toEqual(["k", "Bearer k"]);
      mockFetch(() => json({ success: true, data: { status: "Completed", results: [{ platform: "tiktok", status: "failed", success: false, error: "spam_risk_too_many_posts" }] } }));
      const err = await limeSocialPublish(input({ uploadRef: { via: "lime-social", requestId: "r" } }), "joe").catch((e) => e);
      expect(err.message).toContain("spam_risk_too_many_posts");
      mockFetch(() => json({ success: false, error: { message: "No connected account" } }, 404));
      expect(await limeSocialPublish(input(), "joe").catch((e) => e.opts)).toMatchObject({ userAction: true, status: 404 });
    } finally {
      process.env.LIME_SOCIAL_API_KEY = prev;
      resetEnvCache();
    }
  });
});

describe("TikTok through Zernio", () => {
  it("finds the account by username, posts publicly with consent flags, then confirms from the post endpoint", async () => {
    const { resetEnvCache } = await import("@/lib/env");
    const { zernioPublish } = await import("@/lib/providers/platforms/zernio");
    const prev = process.env.ZERNIO_API_KEY;
    process.env.ZERNIO_API_KEY = "z-key";
    resetEnvCache();
    try {
      let leg: Record<string, unknown> = { platform: "tiktok", status: "processing" };
      const calls = mockFetch((c) => {
        if (c.url.startsWith("https://zernio.com/api/v1/accounts")) return json({ data: [{ id: "acc_other", platform: "tiktok", username: "someone" }, { id: "acc_1", platform: "tiktok", username: "jooe424" }] });
        if (c.url === "https://zernio.com/api/v1/posts" && c.method === "POST") return json({ message: "ok", post: { _id: "p1", status: "processing", platforms: [leg] } }, 201);
        if (c.url === "https://zernio.com/api/v1/posts/p1") return json({ id: "p1", platforms: [leg] });
        throw new Error(`unexpected ${c.method} ${c.url}`);
      });
      let ref: Record<string, unknown> | null = null;
      const inp = input({ privacy: "PUBLIC_TO_EVERYONE", options: { disableDuet: true } });
      inp.saveUploadRef = async (r: Record<string, unknown>) => {
        ref = r;
        inp.uploadRef = r;
      };
      const first = await zernioPublish(inp, "@jooe424");
      expect(first).toMatchObject({ state: "processing", uploadRef: { via: "zernio", postId: "p1" } });
      const post = calls.find((c) => c.method === "POST")!;
      expect(post.headers.authorization).toBe("Bearer z-key");
      expect(post.headers["idempotency-key"]).toMatch(/^viralos-/);
      expect(JSON.parse(String(post.body))).toMatchObject({
        content: "Caption #a #b",
        mediaItems: [{ type: "video", url: "https://cdn.test/media.mp4" }],
        platforms: [{ platform: "tiktok", accountId: "acc_1" }],
        tiktokSettings: { privacy_level: "PUBLIC_TO_EVERYONE", allow_duet: false, allow_comment: true, content_preview_confirmed: true, express_consent_given: true },
        publishNow: true,
      });
      leg = { platform: "tiktok", status: "published", platformPostId: "777", platformPostUrl: "https://www.tiktok.com/@jooe424/video/777" };
      expect(await zernioPublish(inp, "jooe424")).toMatchObject({ state: "published", providerPostId: "777", url: "https://www.tiktok.com/@jooe424/video/777" });
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
      expect(ref).toMatchObject({ postId: "p1" });
    } finally {
      process.env.ZERNIO_API_KEY = prev;
      resetEnvCache();
    }
  });

  it("names a missing account, reports failures, and resends after TikTok's daily limit", async () => {
    const { resetEnvCache } = await import("@/lib/env");
    const { zernioPublish } = await import("@/lib/providers/platforms/zernio");
    const prev = process.env.ZERNIO_API_KEY;
    delete process.env.ZERNIO_API_KEY;
    resetEnvCache();
    try {
      expect(await zernioPublish(input(), "joe").catch((e) => e.opts)).toMatchObject({ userAction: true, code: "zernio_not_configured" });
      process.env.ZERNIO_API_KEY = "k";
      resetEnvCache();
      mockFetch(() => json({ data: [{ id: "a", platform: "tiktok", username: "other" }] }));
      const missing = await zernioPublish(input(), "joe").catch((e) => e);
      expect(missing.opts.code).toBe("zernio_account_missing");
      expect(missing.message).toContain("connected: other");
      mockFetch(() => json({ id: "p", platforms: [{ platform: "tiktok", status: "failed", error: { message: "video too short" } }] }));
      const failed = await zernioPublish(input({ uploadRef: { via: "zernio", postId: "p" } }), "joe").catch((e) => e);
      expect(failed.message).toContain("video too short");
      expect(failed.opts.userAction).toBe(true);
      let saved: Record<string, unknown> | null = null;
      mockFetch(() => json({ id: "p", platforms: [{ platform: "tiktok", status: "failed", error: { message: "spam_risk_too_many_posts" } }] }));
      const inp = input({ uploadRef: { via: "zernio", postId: "p" } });
      inp.saveUploadRef = async (r: Record<string, unknown>) => void (saved = r);
      const limited = await zernioPublish(inp, "joe").catch((e) => e);
      expect(limited.opts).toMatchObject({ retryable: true, code: "zernio_rate_limited" });
      expect(saved).toEqual({ via: "zernio" });
    } finally {
      process.env.ZERNIO_API_KEY = prev;
      resetEnvCache();
    }
  });
});
