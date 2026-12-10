import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema, serviceDb } from "@/lib/db/client";
import { setAdapterForTests } from "@/lib/providers/platforms";
import { youtubeAdapter } from "@/lib/providers/platforms/youtube";
import { tiktokAdapter } from "@/lib/providers/platforms/tiktok";
import { instagramAdapter } from "@/lib/providers/platforms/instagram";
import { accountSettingsSchema, displayName, withFooter } from "@/lib/account-settings";
import { connectionsForAutoSync, saveConnection, toPublicConnection, updateConnectionSettings } from "@/lib/services/connections";
import { createPost, processTarget, queuePost } from "@/lib/services/publishing";
import { getContentTable, getOverview } from "@/lib/services/analytics";
import { saveUpload } from "@/lib/services/media";
import { createConnection, createUser, scriptedAdapter } from "../helpers";
import type { PublishInput } from "@/lib/providers/platforms/types";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(2048, 1)]);

afterEach(() => setAdapterForTests("youtube", null));

describe("unlimited accounts per platform", () => {
  it("keeps every account of the same platform as its own connection with its own settings", async () => {
    const user = await createUser();
    const accounts = await Promise.all(Array.from({ length: 12 }, () => createConnection(user.id, "tiktok")));
    expect(new Set(accounts.map((a) => a.id)).size).toBe(12);
    await updateConnectionSettings(user.id, accounts[0].id, { label: "Main", posting: { paused: true } });
    await updateConnectionSettings(user.id, accounts[1].id, { label: "Client", analytics: { autoSync: false } });
    const rows = await serviceDb().select().from(schema.platformConnections).where(eq(schema.platformConnections.userId, user.id));
    expect(rows).toHaveLength(12);
    expect(rows.find((r) => r.id === accounts[0].id)!.settings).toEqual({ label: "Main", posting: { paused: true } });
    expect(rows.find((r) => r.id === accounts[1].id)!.settings).toEqual({ label: "Client", analytics: { autoSync: false } });
    expect(rows.find((r) => r.id === accounts[2].id)!.settings).toEqual({});
  });

  it("keeps an account's settings when it is reconnected", async () => {
    const user = await createUser();
    const conn = await createConnection(user.id, "youtube");
    await updateConnectionSettings(user.id, conn.id, { label: "Shorts channel" });
    const again = await saveConnection(user.id, "youtube", { accessToken: "new", scopes: [] }, { externalAccountId: conn.externalAccountId, name: "Renamed" });
    expect(again.id).toBe(conn.id);
    expect(again.settings).toEqual({ label: "Shorts channel" });
    expect(displayName(toPublicConnection(again))).toBe("Shorts channel");
  });

  it("asks each platform to show its account chooser so another account can be added", () => {
    const p = { state: "s", redirectUri: "http://localhost/cb" };
    expect(new URL(youtubeAdapter.buildAuthUrl(p)).searchParams.get("prompt")).toBe("select_account consent");
    expect(new URL(tiktokAdapter.buildAuthUrl(p)).searchParams.get("disable_auto_auth")).toBe("1");
    expect(new URL(instagramAdapter.buildAuthUrl(p)).searchParams.get("force_reauth")).toBe("true");
  });
});

describe("account settings", () => {
  it("only lets the owner change an account's settings", async () => {
    const a = await createUser();
    const b = await createUser();
    const conn = await createConnection(a.id, "youtube");
    expect(await updateConnectionSettings(b.id, conn.id, { label: "hijack" })).toBeNull();
    const [row] = await serviceDb().select().from(schema.platformConnections).where(eq(schema.platformConnections.id, conn.id));
    expect(row.settings).toEqual({});
  });

  it("rejects a default visibility the platform doesn't have", async () => {
    const user = await createUser();
    const conn = await createConnection(user.id, "youtube");
    await expect(updateConnectionSettings(user.id, conn.id, { posting: { defaultPrivacy: "SELF_ONLY" } })).rejects.toMatchObject({ status: 400 });
    await expect(updateConnectionSettings(user.id, conn.id, { posting: { defaultPrivacy: "unlisted" } })).resolves.toMatchObject({ settings: { posting: { defaultPrivacy: "unlisted" } } });
  });

  it("validates the settings shape", () => {
    expect(accountSettingsSchema.safeParse({ label: "x".repeat(61) }).success).toBe(false);
    expect(accountSettingsSchema.safeParse({ posting: { defaultHashtags: Array.from({ length: 31 }, (_, i) => `t${i}`) } }).success).toBe(false);
    expect(accountSettingsSchema.safeParse({ posting: { captionFooter: "x".repeat(501) } }).success).toBe(false);
    expect(accountSettingsSchema.safeParse({ posting: { paused: true, tiktok: { disableDuet: true } }, analytics: { autoSync: false } }).success).toBe(true);
  });

  it("adds the caption footer once", () => {
    const s = { posting: { captionFooter: "Link in bio" } };
    expect(withFooter("Hello", s)).toBe("Hello\n\nLink in bio");
    expect(withFooter(withFooter("Hello", s), s)).toBe("Hello\n\nLink in bio");
    expect(withFooter("", s)).toBe("Link in bio");
    expect(withFooter("Hello", {})).toBe("Hello");
  });
});

describe("per-account posting settings", () => {
  async function setup() {
    const user = await createUser();
    const conn = await createConnection(user.id, "youtube");
    const asset = await saveUpload(user.id, { name: "clip.mp4", type: "video/mp4", buffer: MP4 });
    const post = await createPost(user.id, { title: "My video", baseCaption: "Caption", mediaAssetId: asset.id, targets: [{ connectionId: conn.id, title: "My video", caption: "Hello", hashtags: [], privacy: "private" }] });
    const [target] = await serviceDb().select().from(schema.postTargets).where(eq(schema.postTargets.postId, post.id));
    return { user, conn, post, target };
  }

  it("won't queue a post to a paused account", async () => {
    const { user, conn, post } = await setup();
    await updateConnectionSettings(user.id, conn.id, { label: "Paused one", posting: { paused: true } });
    const err = await queuePost(user.id, post.id, {}).catch((e) => e);
    expect(err).toMatchObject({ status: 422 });
    expect(JSON.stringify(err.details)).toMatch(/Paused one: publishing to this account is paused/);
  });

  it("stops a queued post when its account is paused before it goes out", async () => {
    const { user, conn, post, target } = await setup();
    const adapter = scriptedAdapter("youtube", [{ state: "published", providerPostId: "v1", url: null, uploadRef: {} }]);
    setAdapterForTests("youtube", adapter);
    await queuePost(user.id, post.id, {});
    await updateConnectionSettings(user.id, conn.id, { posting: { paused: true } });
    await processTarget(target.id, "publish");
    const [t] = await serviceDb().select().from(schema.postTargets).where(eq(schema.postTargets.id, target.id));
    expect(t.status).toBe("requires_user_action");
    expect(t.lastError).toMatch(/paused/);
    expect(adapter.calls).toEqual([]);
  });

  it("sends the account's caption footer to the platform", async () => {
    const { user, conn, post, target } = await setup();
    await updateConnectionSettings(user.id, conn.id, { posting: { captionFooter: "Follow for more" } });
    let sent: PublishInput | null = null;
    const adapter = scriptedAdapter("youtube", [{ state: "published", providerPostId: "v1", url: null, uploadRef: {} }]);
    setAdapterForTests("youtube", { ...adapter, publish: async (input) => ((sent = input), adapter.publish(input)) });
    await queuePost(user.id, post.id, {});
    expect((await processTarget(target.id, "publish")).outcome).toBe("published");
    expect(sent!.caption).toBe("Hello\n\nFollow for more");
  });
});

describe("per-account analytics settings", () => {
  it("leaves accounts with auto sync off out of the scheduled sync", async () => {
    const user = await createUser();
    const on = await createConnection(user.id, "youtube");
    const off = await createConnection(user.id, "youtube");
    await updateConnectionSettings(user.id, off.id, { analytics: { autoSync: false } });
    const ids = await connectionsForAutoSync();
    expect(ids).toContain(on.id);
    expect(ids).not.toContain(off.id);
  });

  it("leaves an account out of All accounts totals, but still shows it on its own", async () => {
    const user = await createUser();
    const main = await createConnection(user.id, "tiktok");
    const client = await createConnection(user.id, "tiktok");
    const now = new Date();
    await serviceDb().insert(schema.metricSnapshots).values([
      { userId: user.id, connectionId: main.id, platform: "tiktok", scope: "content", externalId: "m-1", title: "main", publishedAt: now, metrics: { views: 1000 }, capturedAt: now },
      { userId: user.id, connectionId: client.id, platform: "tiktok", scope: "content", externalId: "c-1", title: "client", publishedAt: now, metrics: { views: 500 }, capturedAt: now },
    ]);
    expect((await getOverview(user.id, { days: 28 })).kpis.views.value).toBe(1500);
    await updateConnectionSettings(user.id, client.id, { analytics: { includeInOverview: false } });
    expect((await getOverview(user.id, { days: 28 })).kpis.views.value).toBe(1000);
    expect((await getOverview(user.id, { days: 28, connectionId: client.id })).kpis.views.value).toBe(500);
    const table = await getContentTable(user.id, { connectionId: client.id });
    expect(table.map((r) => r.title)).toEqual(["client"]);
  });
});
