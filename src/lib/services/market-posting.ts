import { and, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import { schema, withUser } from "../db/client";
import { generateStructured, isAIConfigured } from "../providers/ai";
import { ApiError } from "../api/errors";
import { MARKETS, MARKET_IDS, MARKET_MAX_HASHTAGS, nextMarketSlots, type MarketId } from "../markets";

/**
 * Helpers for posts aimed at a market (USA / France): the next peak times in that country, and the
 * caption rewritten for it, in its language, with a few hashtags that people there actually use.
 */

const bestTimesQuery = z.object({
  market: z.enum(MARKET_IDS),
  connections: z
    .string()
    .max(2000)
    .optional()
    .transform((v) => (v ? v.split(",").map((x) => x.trim()).filter((x) => z.string().uuid().safeParse(x).success) : [])),
  count: z.coerce.number().int().min(1).max(12).default(6),
});

/** The next peak slots in the market's time zone, avoiding posts already scheduled on the chosen accounts. */
export async function marketBestTimes(userId: string, raw: unknown) {
  const q = bestTimesQuery.parse(raw);
  const now = new Date();
  const taken = q.connections.length
    ? await withUser(userId, (tx) =>
        tx
          .select({ at: schema.postTargets.scheduledAt })
          .from(schema.postTargets)
          .where(and(inArray(schema.postTargets.connectionId, q.connections), inArray(schema.postTargets.status, ["scheduled", "queued"]), gte(schema.postTargets.scheduledAt, now))),
      )
    : [];
  const m = MARKETS[q.market];
  return {
    market: q.market,
    timeZone: m.timeZone,
    source: m.slotSource,
    slots: nextMarketSlots(q.market, now, q.count, taken.map((t) => t.at).filter((d): d is Date => !!d)),
  };
}

const localizeInput = z.object({
  market: z.enum(MARKET_IDS),
  title: z.string().max(200).default(""),
  caption: z.string().max(5000).default(""),
  hashtags: z.array(z.string().max(100)).max(40).default([]),
});

const localizedSchema = z.object({
  caption: z.string().trim().min(1).max(2000),
  hashtags: z.array(z.string().trim().min(2).max(60)).min(1).max(8),
});

const SYSTEM = `You adapt TikTok captions for one country's audience. Write the caption the way a native creator in that country would: natural, short (one to three lines), a hook first, then one clear call to action if the original has one. Keep every fact, offer, link mention and claim from the original; never invent prices, results, numbers or promises. No hashtags inside the caption.
Hashtags: 3 to 5, specific to the video's topic and actually used by people in that country, in its language where natural. No generic reach tags (#fyp, #viral, #foryou, #pourtoi, #trending), no shopping tags (#TikTokMadeMeBuyIt, #ShopNow, #deals) unless the video sells a product to viewers, and no tags in another country's language.`;

/** Rewrite a caption for a market. */
export async function localizeForMarket(raw: unknown) {
  const input = localizeInput.parse(raw);
  if (!input.caption.trim() && !input.title.trim()) throw new ApiError(400, "Write a title or caption first, then localize it.", "empty");
  if (!isAIConfigured()) throw new ApiError(503, "Localizing needs an AI provider (AI Team → Your computer, or an AI key in the owner console).", "not_configured");
  const m = MARKETS[input.market as MarketId];
  const res = await generateStructured(localizedSchema, {
    system: SYSTEM,
    prompt: `Country: ${m.label}. Language: ${m.language}.\nVideo title: ${input.title || "(none)"}\nOriginal caption: ${input.caption || "(none)"}\nOriginal hashtags: ${input.hashtags.map((h) => `#${h.replace(/^#+/, "")}`).join(" ") || "(none)"}\n\nReturn the caption for ${m.label} and 3–5 hashtags (without #).`,
    maxTokens: 900,
    temperature: 0.5,
    shapeHint: `{ "caption": "…", "hashtags": ["tag1", "tag2", "tag3"] }`,
  });
  const seen = new Set<string>();
  const hashtags = res.data.hashtags
    .map((h) => h.replace(/^#+/, "").replace(/\s+/g, ""))
    .filter((h) => h && !seen.has(h.toLowerCase()) && seen.add(h.toLowerCase()))
    .slice(0, MARKET_MAX_HASHTAGS);
  return { market: input.market, caption: res.data.caption.replace(/\s#\S+/g, "").trim(), hashtags, provider: `${res.provider}/${res.model}` };
}
