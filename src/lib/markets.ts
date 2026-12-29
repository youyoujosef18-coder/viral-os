import { formatInTimeZone, fromZonedTime } from "date-fns-tz";

/**
 * Target markets for posts (USA, France). TikTok shows a video first to people in the country where the
 * *account* was registered, so a market is honoured by sending the post to an account registered there,
 * at that country's peak hours, with a caption in its language. Shared by the server and the browser.
 */

export const MARKET_IDS = ["us", "fr"] as const;
export type MarketId = (typeof MARKET_IDS)[number];

type Market = {
  id: MarketId;
  label: string;
  flag: string;
  timeZone: string;
  language: string;
  /** Peak posting times, local wall clock, by ISO weekday (1 = Monday … 7 = Sunday). */
  slots: Record<1 | 2 | 3 | 4 | 5 | 6 | 7, string[]>;
  slotSource: string;
};

const TUE_THU_US = ["14:30", "17:30"];
const WEEK_FR = ["07:30", "19:30"];
const MID_FR = ["07:30", "15:00", "19:30"];

export const MARKETS: Record<MarketId, Market> = {
  us: {
    id: "us",
    label: "USA",
    flag: "🇺🇸",
    timeZone: "America/New_York",
    language: "English (US)",
    // Sprout Social 2026 (~2B engagements): Tue–Thu 2–6 pm local is strongest, Mon 3–5 pm, Saturday weakest.
    // Buffer 2026 (7.1M posts): Sunday 9 am, Monday 1 pm and Friday evening.
    slots: { 1: ["13:00", "15:30"], 2: TUE_THU_US, 3: TUE_THU_US, 4: TUE_THU_US, 5: ["19:00"], 6: [], 7: ["09:00"] },
    slotSource: "Sprout Social and Buffer 2026 studies, US Eastern time",
  },
  fr: {
    id: "fr",
    label: "France",
    flag: "🇫🇷",
    timeZone: "Europe/Paris",
    language: "French",
    // Metricool: early morning (6–10 h) and evening (19–23 h); Sprout Social 2026: Tue–Thu 14–18 h;
    // Hootsuite: Saturday 10–18 h.
    slots: { 1: WEEK_FR, 2: MID_FR, 3: MID_FR, 4: MID_FR, 5: WEEK_FR, 6: ["10:30"], 7: WEEK_FR },
    slotSource: "Metricool, Sprout Social and Hootsuite studies, Paris time",
  },
};

export const isMarket = (v: unknown): v is MarketId => typeof v === "string" && (MARKET_IDS as readonly string[]).includes(v);

/** For a market post, keep to a handful of hashtags used in that country. */
export const MARKET_MAX_HASHTAGS = 5;
/** A post can't reuse the same text template on the same account within this many days. */
export const REPEAT_WINDOW_DAYS = 3;
/** Best-time suggestions keep this far from posts already scheduled on the same accounts. */
const SLOT_GAP_MS = 90 * 60_000;

export type MarketSlot = { at: string; local: string; label: string };

/**
 * The next `count` peak slots for a market after `from`, skipping times within 90 minutes of `taken`
 * (posts already scheduled on the chosen accounts). `maxDays` bounds the search (longer for bulk plans).
 */
export function nextMarketSlots(marketId: MarketId, from: Date, count = 6, taken: Date[] = [], maxDays = 21): MarketSlot[] {
  const m = MARKETS[marketId];
  const out: MarketSlot[] = [];
  const earliest = from.getTime() + 10 * 60_000;
  for (let day = 0; day < maxDays && out.length < count; day++) {
    const d = new Date(from.getTime() + day * 86_400_000);
    const date = formatInTimeZone(d, m.timeZone, "yyyy-MM-dd");
    // ISO weekday of that calendar date in the market (noon avoids DST edges).
    const weekday = Number(formatInTimeZone(fromZonedTime(`${date}T12:00`, m.timeZone), m.timeZone, "i")) as 1 | 2 | 3 | 4 | 5 | 6 | 7;
    for (const hhmm of m.slots[weekday]) {
      const at = fromZonedTime(`${date}T${hhmm}`, m.timeZone);
      if (at.getTime() < earliest) continue;
      if (taken.some((t) => Math.abs(t.getTime() - at.getTime()) < SLOT_GAP_MS)) continue;
      if (out.some((s) => s.at === at.toISOString())) continue;
      out.push({ at: at.toISOString(), local: `${date}T${hhmm}`, label: formatInTimeZone(at, m.timeZone, "EEE d MMM, HH:mm") });
      if (out.length >= count) break;
    }
  }
  return out;
}

/** Peak slots per day in a market (the most a bulk plan can place on one day by default). */
export const maxSlotsPerDay = (marketId: MarketId) => Math.max(...Object.values(MARKETS[marketId].slots).map((s) => s.length));

/**
 * The text "template" a post is made from: its title (or caption) without numbers, punctuation, accents
 * or a "(copy)" suffix, so "Infinity Ad 18 – Link in Bio 1" and "… 2" count as the same template.
 */
export function templateKey(title: string, caption = ""): string {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\(copy\)/g, " ")
      .replace(/#\S+/g, " ")
      .replace(/[^\p{L}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  const t = norm(title);
  return t.length >= 6 ? t : norm(caption).slice(0, 80);
}
