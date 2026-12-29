/**
 * Target markets (USA / France): peak slots in the market's time zone, the account-country check, the
 * hashtag limit, the repeat-template guard, and caption localization.
 */
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import { schema, serviceDb } from "@/lib/db/client";
import { createPost, duplicatePost, queuePost } from "@/lib/services/publishing";
import { marketBestTimes, localizeForMarket } from "@/lib/services/market-posting";
import { saveUpload } from "@/lib/services/media";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { MARKETS, nextMarketSlots, templateKey } from "@/lib/markets";
import { createConnection, createUser } from "../helpers";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(2048, 1)]);

afterEach(() => setAIProviderForTests(null));

async function setup(accountMarket?: "us" | "fr") {
  const user = await createUser();
  const conn = await createConnection(user.id, "tiktok");
  if (accountMarket) await serviceDb().update(schema.platformConnections).set({ settings: { posting: { market: accountMarket } } }).where(eq(schema.platformConnections.id, conn.id));
  const asset = await saveUpload(user.id, { name: "clip.mp4", type: "video/mp4", buffer: MP4 });
  const make = (title: string, market: "us" | "fr" | null, hashtags = ["quiz", "culturegenerale"], mediaAssetId = asset.id) =>
    createPost(user.id, { title, baseCaption: "Teste ta culture", mediaAssetId, market, timezone: market ? MARKETS[market].timeZone : "UTC", targets: [{ connectionId: conn.id, caption: "", hashtags, privacy: "PUBLIC_TO_EVERYONE" }] });
  const newVideo = async (tag: string) => (await saveUpload(user.id, { name: `${tag}.mp4`, type: "video/mp4", buffer: Buffer.concat([MP4, Buffer.from(tag)]) })).id;
  return { user, conn, make, newVideo };
}

const inDays = (d: number) => new Date(Date.now() + d * 86_400_000);

describe("market slots", () => {
  it("France: peak times in Paris time; the mid-week afternoon slot only Tue–Thu", () => {
    // Monday 22 Dec 2026, 08:00 in Paris
    const from = new Date("2026-12-22T07:00:00Z"); // Tuesday 08:00 Paris (UTC+1 in winter)
    const slots = nextMarketSlots("fr", from, 6);
    expect(slots.map((s) => s.local)).toEqual(["2026-12-22T15:00", "2026-12-22T19:30", "2026-12-23T07:30", "2026-12-23T15:00", "2026-12-23T19:30", "2026-12-24T07:30"]);
    expect(slots[0].at).toBe("2026-12-22T14:00:00.000Z");
    for (const s of slots) expect(formatInTimeZone(new Date(s.at), "Europe/Paris", "yyyy-MM-dd'T'HH:mm")).toBe(s.local);
  });

  it("USA: Eastern time, no Saturday slots, and keeps 90 minutes from posts already scheduled", () => {
    const fri = new Date("2026-12-25T12:00:00Z"); // Friday 07:00 New York
    const slots = nextMarketSlots("us", fri, 4);
    expect(slots.map((s) => s.local)).toEqual(["2026-12-25T19:00", "2026-12-27T09:00", "2026-12-28T13:00", "2026-12-28T15:30"]);
    expect(slots.some((s) => s.label.startsWith("Sat"))).toBe(false);
    const taken = [new Date(slots[0].at)];
    expect(nextMarketSlots("us", fri, 1, taken)[0].local).toBe("2026-12-27T09:00");
  });

  it("handles the summer time change (Paris is UTC+2 in July)", () => {
    const slots = nextMarketSlots("fr", new Date("2026-07-07T04:00:00Z"), 1); // Tuesday 06:00 Paris
    expect(slots[0]).toMatchObject({ local: "2026-07-07T07:30", at: "2026-07-07T05:30:00.000Z" });
  });
});

describe("templateKey", () => {
  it("treats numbered variants and copies as the same template", () => {
    expect(templateKey("Infinity Ad 18 – Link in Bio 1")).toBe(templateKey("Infinity Ad 18 – Link in Bio 2 (copy)"));
    expect(templateKey("Quiz Géographie #4")).toBe(templateKey("quiz geographie 5"));
    expect(templateKey("Quiz Géographie")).not.toBe(templateKey("Quiz Histoire"));
    expect(templateKey("Ad", "Same caption text here")).toBe(templateKey("Ad 2", "Same caption text here"));
  });
});

describe("queueing a market post", () => {
  it("refuses an account registered in another country", async () => {
    const { user, make } = await setup("us");
    const post = await make("Quiz culture G", "fr");
    await expect(queuePost(user.id, post.id, { scheduledAt: inDays(1) })).rejects.toMatchObject({ status: 422, details: [expect.stringMatching(/registered in USA.*France/)] });
  });

  it("refuses more than 5 hashtags, and accepts the post once trimmed", async () => {
    const { user, make, conn } = await setup("fr");
    const post = await make("Quiz drapeaux", "fr", ["quiz", "culturegenerale", "drapeaux", "geographie", "histoire", "testculture"]);
    await expect(queuePost(user.id, post.id, { scheduledAt: inDays(1) })).rejects.toMatchObject({ status: 422, details: [expect.stringMatching(/6 hashtags.*5 or fewer/)] });
    await serviceDb().update(schema.postTargets).set({ hashtags: ["quiz", "drapeaux", "geographie"] }).where(eq(schema.postTargets.connectionId, conn.id));
    await expect(queuePost(user.id, post.id, { scheduledAt: inDays(1) })).resolves.toBeTruthy();
  });

  it("blocks the same text template on the same account within 3 days, allows it after", async () => {
    const { user, make, newVideo } = await setup("fr");
    const first = await make("Infinity Ad 18 – Link in Bio 1", "fr");
    await queuePost(user.id, first.id, { scheduledAt: inDays(1) });
    const second = await make("Infinity Ad 18 – Link in Bio 2", "fr", undefined, await newVideo("ad18b"));
    await expect(queuePost(user.id, second.id, { scheduledAt: inDays(2) })).rejects.toMatchObject({ status: 422, details: [expect.stringMatching(/repeats "Infinity Ad 18 – Link in Bio 1".*3 days/)] });
    // A duplicated post counts too.
    const copy = await duplicatePost(user.id, first.id);
    expect(copy.market).toBe("fr");
    await expect(queuePost(user.id, copy.id, { scheduledAt: inDays(1.5) })).rejects.toMatchObject({ status: 422 });
    // Four days later is fine, and so is a different video idea the same day.
    await expect(queuePost(user.id, second.id, { scheduledAt: inDays(5) })).resolves.toBeTruthy();
    const other = await make("Quiz Révolution française", "fr", undefined, await newVideo("revolution"));
    await expect(queuePost(user.id, other.id, { scheduledAt: inDays(1) })).resolves.toBeTruthy();
  });

  it("allows a numbered series with different captions, but not the same video again", async () => {
    const { user, conn } = await setup("fr");
    const mk = async (title: string, caption: string, mediaAssetId: string) =>
      createPost(user.id, { title, baseCaption: caption, mediaAssetId, market: "fr", timezone: "Europe/Paris", targets: [{ connectionId: conn.id, caption: "", hashtags: ["quiz"], privacy: "PUBLIC_TO_EVERYONE" }] });
    const v4 = await saveUpload(user.id, { name: "q4.mp4", type: "video/mp4", buffer: Buffer.concat([MP4, Buffer.from("4")]) });
    const v5 = await saveUpload(user.id, { name: "q5.mp4", type: "video/mp4", buffer: Buffer.concat([MP4, Buffer.from("5")]) });
    const ep4 = await mk("Quiz culture G #4", "Les capitales d'Europe", v4.id);
    await queuePost(user.id, ep4.id, { scheduledAt: inDays(1) });
    const ep5 = await mk("Quiz culture G #5", "Les rois de France", v5.id);
    await expect(queuePost(user.id, ep5.id, { scheduledAt: inDays(1.5) })).resolves.toBeTruthy();
    const reupload = await mk("Totally new title", "And a new caption", v4.id);
    await expect(queuePost(user.id, reupload.id, { scheduledAt: inDays(2) })).rejects.toMatchObject({ status: 422, details: [expect.stringMatching(/repeats "Quiz culture G #4"/)] });
  });

  it("leaves posts without a market exactly as before", async () => {
    const { user, make } = await setup("us");
    const a = await make("Infinity Ad 1", null, ["a", "b", "c", "d", "e", "f", "g"]);
    await queuePost(user.id, a.id, { scheduledAt: inDays(1) });
    const b = await make("Infinity Ad 2", null, ["a", "b", "c", "d", "e", "f", "g"]);
    await expect(queuePost(user.id, b.id, { scheduledAt: inDays(1.1) })).resolves.toBeTruthy();
  });
});

describe("best times endpoint", () => {
  it("skips times already scheduled on the chosen accounts", async () => {
    const { user, make, conn } = await setup("fr");
    const free = await marketBestTimes(user.id, { market: "fr", connections: conn.id, count: "3" });
    expect(free).toMatchObject({ timeZone: "Europe/Paris" });
    expect(free.slots).toHaveLength(3);
    const post = await make("Quiz histoire", "fr");
    await queuePost(user.id, post.id, { scheduledAt: new Date(free.slots[0].at) });
    const after = await marketBestTimes(user.id, { market: "fr", connections: conn.id, count: "3" });
    expect(after.slots[0].at).not.toBe(free.slots[0].at);
    expect(after.slots[0].at).toBe(free.slots[1].at);
  });
});

describe("localize", () => {
  it("rewrites for the market and keeps 5 clean hashtags", async () => {
    const calls: GenerateParams[] = [];
    setAIProviderForTests({
      name: "mock",
      model: "m1",
      generateText: async (p) => {
        calls.push(p);
        return JSON.stringify({ caption: "Combien auras-tu ? Teste ta culture générale #quiz", hashtags: ["#quiz", "culturegenerale", "Quiz", "testculture", "apprendresurtiktok", "histoire", "geographie"] });
      },
    });
    const r = await localizeForMarket({ market: "fr", title: "Quiz", caption: "How many will you get?", hashtags: ["fyp", "viral"] });
    expect(r.caption).toBe("Combien auras-tu ? Teste ta culture générale");
    expect(r.hashtags).toEqual(["quiz", "culturegenerale", "testculture", "apprendresurtiktok", "histoire"]);
    expect(calls[0].prompt).toMatch(/Country: France\. Language: French/);
    expect(calls[0].system).toMatch(/No generic reach tags/);
  });

  it("asks for something to localize", async () => {
    await expect(localizeForMarket({ market: "us", title: "", caption: "" })).rejects.toMatchObject({ status: 400 });
  });
});
