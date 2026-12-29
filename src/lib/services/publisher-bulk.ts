import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { fromZonedTime, formatInTimeZone } from "date-fns-tz";
import { schema, serviceDb, withUser } from "../db/client";
import { generateStructured } from "../providers/ai";
import { ApiError, notFound } from "../api/errors";
import { PRIVACY_OPTIONS, accountMarket, displayName, withDefaultHashtags, type AccountSettings } from "../account-settings";
import { MARKETS, MARKET_IDS, MARKET_MAX_HASHTAGS, maxSlotsPerDay, nextMarketSlots, type MarketId } from "../markets";
import { createPost, queuePost } from "./publishing";
import { notify } from "./notifications";
import { logger } from "../logger";

/**
 * Bulk schedules from the Publishing Manager: up to 1,000 posts in one command, each with its own
 * caption and hashtags. The captions either come from a list the user pasted (one post per line) or
 * are written by the AI in batches. A job is carried out a batch at a time (by the page while it's
 * open, and by the background upkeep otherwise), so no single request runs too long.
 */
export const MAX_BULK_POSTS = 1000;
/** Posts per account per day the planner allows, to stay under the platforms' own posting caps. */
export const DAILY_CAP: Record<string, number> = { tiktok: 15, youtube: 50, instagram: 50 };
const WRITE_BATCH = 25;
const SCHEDULE_BATCH = 40;
const LOCK_MS = 4 * 60_000;

export type BulkAccount = { id: string; platform: string; name: string; privacy: string; options: Record<string, unknown>; settings: AccountSettings | null };
export type BulkItem = { title: string; caption: string; hashtags: string[]; mediaId: string; mediaName: string; when: string; postId?: string; error?: string; state: "new" | "written" | "done" | "failed" };
export type MediaRow = { id: string; filename: string; kind: string; folder: string; createdAt: Date };

const fmtLocal = (d: Date, tz: string) => formatInTimeZone(d, tz, "EEE yyyy-MM-dd HH:mm");

// ------------------------------------------------------------------ pasted lists

/**
 * "file.mp4 | 2026-12-20 18:00 | caption | #tag #tag", one post per line (tabs work as separators too).
 * Lines that don't look like this are ignored, so a command can sit above the list.
 */
export function parsePastedRows(text: string) {
  const rows: { media: string; when: string; caption: string; hashtags: string[]; line: number }[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const parts = raw.includes("|") ? raw.split("|") : raw.includes("\t") ? raw.split("\t") : null;
    if (!parts || parts.length < 3) return;
    const [media, when, caption, tags = ""] = parts.map((p) => p.trim());
    if (!media || !/^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}$/.test(when)) return;
    const hashtags = (tags.match(/#?[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.replace(/^#/, "")).filter(Boolean).slice(0, 30);
    rows.push({ media, when, caption: caption.slice(0, 5000), hashtags, line: i + 1 });
  });
  return rows;
}

/** The message with a long pasted list replaced by a short summary, for the AI prompt and the history. */
export function summarizePasted(text: string, rows: ReturnType<typeof parsePastedRows>) {
  if (rows.length < 2) return text;
  const lines = text.split(/\r?\n/);
  const listLines = new Set(rows.map((r) => r.line - 1));
  const rest = lines.filter((_, i) => !listLines.has(i)).join("\n").trim();
  const sample = rows.slice(0, 3).map((r) => `${r.media} | ${r.when} | ${r.caption.slice(0, 60)}`).join("\n");
  return `${rest}\n[Pasted list: ${rows.length} posts (file | time | caption | hashtags). First rows:\n${sample}]`.trim();
}

// ------------------------------------------------------------------ planning

export const bulkActionSchema = z.object({
  type: z.literal("bulk_schedule"),
  accountIds: z.array(z.string().trim()).min(1).max(20),
  source: z.enum(["pasted", "write"]),
  brief: z.string().trim().max(2000).nullable().optional(),
  count: z.coerce.number().int().min(1).max(MAX_BULK_POSTS).nullable().optional(),
  media: z
    .object({
      ids: z.array(z.string().trim()).max(MAX_BULK_POSTS).nullable().optional(),
      folder: z.string().trim().max(200).nullable().optional(),
      newest: z.coerce.number().int().min(1).max(MAX_BULK_POSTS).nullable().optional(),
      all: z.boolean().nullable().optional(),
    })
    .nullable()
    .optional(),
  repeatMedia: z.boolean().nullable().optional(),
  start: z.string().trim().max(40).nullable().optional(),
  times: z.array(z.string().trim().regex(/^\d{1,2}:\d{2}$/)).max(24).nullable().optional(),
  hashtags: z.array(z.string().trim().max(100)).max(10).nullable().optional(),
  privacy: z.string().trim().max(40).nullable().optional(),
  /** Target market: its accounts only, its peak times (or "times" in its time zone), captions in its language. */
  market: z.enum(MARKET_IDS).nullable().optional(),
});
export type BulkAction = z.infer<typeof bulkActionSchema>;

export async function allMedia(userId: string): Promise<MediaRow[]> {
  return withUser(userId, (tx) =>
    tx
      .select({ id: schema.mediaAssets.id, filename: schema.mediaAssets.filename, kind: schema.mediaAssets.kind, folder: schema.mediaAssets.folder, createdAt: schema.mediaAssets.createdAt })
      .from(schema.mediaAssets)
      .where(inArray(schema.mediaAssets.kind, ["video", "image"]))
      .orderBy(desc(schema.mediaAssets.createdAt))
      .limit(5000),
  );
}

type Conn = typeof schema.platformConnections.$inferSelect;

function slotTimes(start: string, times: string[], count: number, tz: string, now: Date) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(start);
  if (!m) throw new Error(`"${start}" isn't a start date I can use (YYYY-MM-DD)`);
  const sorted = [...new Set(times.map((t) => t.padStart(5, "0")))].sort();
  const out: Date[] = [];
  const day = new Date(`${m[1]}T12:00:00Z`);
  for (let d = 0; out.length < count && d < 3660; d++) {
    const date = new Date(day.getTime() + d * 86_400_000).toISOString().slice(0, 10);
    for (const t of sorted) {
      const at = fromZonedTime(`${date}T${t}:00`, tz);
      if (at.getTime() > now.getTime() + 2 * 60_000) out.push(at);
      if (out.length >= count) break;
    }
  }
  return out;
}

/**
 * Turn the AI's bulk action (and the pasted list, if any) into concrete items, checked against the
 * user's own accounts and media and the platforms' daily caps. Throws with a readable reason.
 */
export function buildBulk(
  a: BulkAction,
  ctx: { conns: Conn[]; media: MediaRow[]; pasted: ReturnType<typeof parsePastedRows>; tz: string; now?: Date; accountDefaults: (c: Conn) => { privacy: string; options: Record<string, unknown> }; findAccount: (ref: string) => Conn | undefined },
) {
  const now = ctx.now ?? new Date();
  const accounts: BulkAccount[] = [];
  for (const ref of a.accountIds) {
    const c = ctx.findAccount(ref);
    if (!c) throw new Error(`I couldn't find the account "${ref}"`);
    if (accounts.some((x) => x.id === c.id)) continue;
    const mk = accountMarket(c.settings as AccountSettings);
    if (a.market && mk && mk !== a.market) throw new Error(`${displayName(c)} is registered in ${MARKETS[mk].label}; a ${MARKETS[a.market].label} schedule needs accounts registered in ${MARKETS[a.market].label}`);
    const d = ctx.accountDefaults(c);
    const privacy = a.privacy && PRIVACY_OPTIONS[c.platform]?.some((o) => o.value === a.privacy) ? a.privacy : d.privacy;
    accounts.push({ id: c.id, platform: c.platform, name: displayName(c), privacy, options: d.options, settings: (c.settings as AccountSettings) ?? null });
  }
  const market: MarketId | null = a.market ?? null;
  const tagCap = market ? MARKET_MAX_HASHTAGS : 30;
  const extraTags = (a.hashtags ?? []).map((h) => h.replace(/^#+/, "")).filter(Boolean).slice(0, tagCap);
  const byName = new Map(ctx.media.map((m) => [m.filename.toLowerCase(), m]));
  const byId = new Map(ctx.media.map((m) => [m.id, m]));

  let items: BulkItem[];
  if (a.source === "pasted") {
    if (!ctx.pasted.length) throw new Error("I didn't find a pasted list. Paste one post per line: file | YYYY-MM-DD HH:mm | caption | #hashtags");
    if (ctx.pasted.length > MAX_BULK_POSTS) throw new Error(`the list has ${ctx.pasted.length} posts; the limit is ${MAX_BULK_POSTS} per command`);
    const problems: string[] = [];
    items = [];
    for (const r of ctx.pasted) {
      const media = byId.get(r.media) ?? byName.get(r.media.toLowerCase());
      if (!media) {
        problems.push(`line ${r.line}: "${r.media}" isn't in your media library`);
        continue;
      }
      const at = fromZonedTime(`${r.when.replace(" ", "T").replace(/T(\d):/, "T0$1:")}:00`, ctx.tz);
      if (Number.isNaN(at.getTime()) || at.getTime() < now.getTime() - 60_000) {
        problems.push(`line ${r.line}: ${r.when} is in the past`);
        continue;
      }
      items.push({ title: titleFrom(r.caption, media.filename), caption: r.caption, hashtags: [...new Set([...r.hashtags, ...extraTags])].slice(0, tagCap), mediaId: media.id, mediaName: media.filename, when: at.toISOString(), state: "written" });
    }
    if (problems.length) throw new Error(`fix these lines and send the list again: ${problems.slice(0, 8).join("; ")}${problems.length > 8 ? `; and ${problems.length - 8} more` : ""}`);
  } else {
    // Which files: listed ids, a folder, the newest N, or all videos.
    let pool: MediaRow[] = [];
    const sel = a.media ?? {};
    if (sel.ids?.length) {
      for (const id of sel.ids) {
        const m = byId.get(id) ?? byName.get(id.toLowerCase());
        if (!m) throw new Error(`the media file "${id}" isn't in your library`);
        pool.push(m);
      }
    } else if (sel.folder) {
      pool = ctx.media.filter((m) => m.folder.toLowerCase() === sel.folder!.toLowerCase());
      if (!pool.length) throw new Error(`the folder "${sel.folder}" has no videos or images`);
    } else if (sel.newest) pool = ctx.media.slice(0, sel.newest);
    else if (sel.all) pool = ctx.media;
    if (!pool.length) throw new Error("say which videos to use (a folder, the newest N, or all of them)");
    pool = [...pool].reverse(); // oldest first, so the posting order follows the library
    const count = Math.min(a.count ?? pool.length, MAX_BULK_POSTS);
    if (count > pool.length && !a.repeatMedia) {
      throw new Error(`you asked for ${count} posts but picked ${pool.length} file${pool.length === 1 ? "" : "s"}; pick more files, lower the number, or say that repeating files is OK`);
    }
    let slots: Date[];
    if (market && !a.times?.length) {
      // That country's peak times, from the start day (in its own time zone).
      const mtz = MARKETS[market].timeZone;
      const startAt = a.start && /^\d{4}-\d{2}-\d{2}/.test(a.start) ? fromZonedTime(`${a.start.slice(0, 10)}T00:00:00`, mtz) : now;
      const from = startAt.getTime() > now.getTime() ? startAt : now;
      slots = nextMarketSlots(market, from, count, [], 3660).map((s) => new Date(s.at));
    } else {
      const times = a.times?.length ? a.times : ["18:00"];
      const slotTz = market ? MARKETS[market].timeZone : ctx.tz;
      const start = a.start || formatInTimeZone(now, slotTz, "yyyy-MM-dd");
      slots = slotTimes(start, times, count, slotTz, now);
    }
    if (slots.length < count) throw new Error("I couldn't fit that many posts in the schedule");
    items = slots.map((at, i) => {
      const m = pool[i % pool.length];
      return { title: "", caption: "", hashtags: extraTags, mediaId: m.id, mediaName: m.filename, when: at.toISOString(), state: "new" as const };
    });
  }
  if (!items.length) throw new Error("there's nothing to schedule");

  // Daily caps per account (counted on the user's calendar).
  const perDay = new Map<string, number>();
  for (const it of items) {
    const day = formatInTimeZone(new Date(it.when), ctx.tz, "yyyy-MM-dd");
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  const busiest = Math.max(...perDay.values());
  for (const acc of accounts) {
    const cap = DAILY_CAP[acc.platform] ?? 50;
    if (busiest > cap) throw new Error(`${busiest} posts on one day is more than VIRAL OS allows for ${acc.platform} (${cap} a day per account, to stay under the platform's own limits); spread them over more days`);
  }
  if (accounts.some((x) => x.platform === "youtube") && busiest > 100) throw new Error("YouTube allows about 100 uploads a day for the whole app; spread them over more days");
  if (market && !a.times?.length && busiest > maxSlotsPerDay(market)) throw new Error("too many posts per day for that country's peak times");
  items.sort((x, y) => x.when.localeCompare(y.when));
  return { accounts, items, market };
}

function titleFrom(caption: string, filename: string) {
  const first = caption.split(/\r?\n/)[0].replace(/#[\p{L}\p{N}_]+/gu, "").trim();
  return (first || filename.replace(/\.[a-z0-9]+$/i, "")).slice(0, 90);
}

// ------------------------------------------------------------------ jobs

export async function createJob(userId: string, input: { source: "pasted" | "write"; brief: string | null; tz: string; accounts: BulkAccount[]; items: BulkItem[]; market?: MarketId | null }) {
  const [job] = await serviceDb()
    .insert(schema.publisherJobs)
    .values({ userId, source: input.source, brief: input.brief, timezone: input.tz, market: input.market ?? null, accounts: input.accounts, items: input.items, total: input.items.length, written: input.items.filter((i) => i.state !== "new").length })
    .returning();
  return job;
}

export async function attachJob(jobId: string, messageId: string) {
  await serviceDb().update(schema.publisherJobs).set({ messageId }).where(eq(schema.publisherJobs.id, jobId));
}

export function publicJob(j: typeof schema.publisherJobs.$inferSelect) {
  const items = j.items as BulkItem[];
  return {
    id: j.id,
    status: j.status,
    source: j.source,
    total: j.total,
    written: j.written,
    scheduled: j.scheduled,
    failed: j.failed,
    error: j.error,
    first: items[0]?.when ?? null,
    last: items[items.length - 1]?.when ?? null,
    accounts: (j.accounts as BulkAccount[]).map(({ id, platform, name, privacy }) => ({ id, platform, name, privacy })),
    preview: items.slice(0, 5).map(({ title, caption, hashtags, mediaName, when }) => ({ title, caption, hashtags, mediaName, when })),
    failures: items.filter((i) => i.state === "failed").slice(0, 20).map(({ mediaName, when, error }) => ({ mediaName, when, error })),
    timezone: j.timezone,
    market: (j.market as MarketId | null) ?? null,
  };
}

export async function getJob(userId: string, id: string) {
  const [j] = await serviceDb().select().from(schema.publisherJobs).where(and(eq(schema.publisherJobs.id, id), eq(schema.publisherJobs.userId, userId)));
  if (!j) throw notFound("Bulk plan");
  return j;
}

export async function startJob(userId: string, id: string) {
  const j = await getJob(userId, id);
  if (j.status !== "proposed") throw new ApiError(409, "This bulk plan was already started or dismissed.", "plan_closed");
  const next = j.written >= j.total ? "scheduling" : "writing";
  await serviceDb().update(schema.publisherJobs).set({ status: next, updatedAt: new Date() }).where(and(eq(schema.publisherJobs.id, id), eq(schema.publisherJobs.status, "proposed")));
  return publicJob({ ...j, status: next });
}

export async function setJobStatus(userId: string, id: string, status: "dismissed" | "cancelled") {
  const j = await getJob(userId, id);
  const allowed = status === "dismissed" ? ["proposed"] : ["writing", "scheduling"];
  if (!allowed.includes(j.status)) throw new ApiError(409, `This bulk plan is ${j.status} and can't be ${status}.`, "plan_closed");
  await serviceDb().update(schema.publisherJobs).set({ status, updatedAt: new Date() }).where(eq(schema.publisherJobs.id, id));
  return publicJob({ ...j, status });
}

const captionBatchSchema = z.object({
  posts: z.array(z.object({ n: z.coerce.number().int(), title: z.string().trim().min(1).max(200), caption: z.string().trim().max(2200), hashtags: z.array(z.string().trim().max(100)).max(30).default([]) })),
});

/**
 * Do the next batch of a job: write up to 25 captions, or create and schedule up to 40 posts.
 * Safe to call from several places at once: a short lock makes sure only one of them works on a job.
 */
export async function stepJob(userId: string, id: string) {
  const db = serviceDb();
  const [j] = await db
    .update(schema.publisherJobs)
    .set({ lockedUntil: new Date(Date.now() + LOCK_MS) })
    .where(and(eq(schema.publisherJobs.id, id), eq(schema.publisherJobs.userId, userId), inArray(schema.publisherJobs.status, ["writing", "scheduling"]), or(isNull(schema.publisherJobs.lockedUntil), lt(schema.publisherJobs.lockedUntil, new Date()))))
    .returning();
  if (!j) return publicJob(await getJob(userId, id));
  const items = j.items as BulkItem[];
  const accounts = j.accounts as BulkAccount[];
  let status = j.status;
  let error: string | null = null;
  try {
    if (status === "writing") {
      const todo = items.map((it, i) => ({ it, i })).filter(({ it }) => it.state === "new").slice(0, WRITE_BATCH);
      if (todo.length) {
        const platforms = [...new Set(accounts.map((a) => a.platform))].join(", ");
        const mk = (j.market as MarketId | null) ?? null;
        const marketRule = mk
          ? ` The posts are for an audience in ${MARKETS[mk].label}: write every title and caption in ${MARKETS[mk].language}, the way a creator from ${MARKETS[mk].label} would, and give 3 to ${MARKET_MAX_HASHTAGS} hashtags people in ${MARKETS[mk].label} use (no generic reach tags like #fyp, #viral or #pourtoi, no shopping tags unless the video sells a product). Titles must differ by more than a number.`
          : " Give 3 to 8 relevant hashtags without the # sign.";
        const { data } = await generateStructured(captionBatchSchema, {
          system: `You write social media captions for a creator's scheduled posts on ${platforms}. Every post gets its own title, caption and hashtags: never repeat a caption. Keep captions under 2,000 characters and titles under 90, hashtags without the # sign. Use only facts given in the brief or the file name; don't invent numbers or claims.${marketRule}`,
          prompt: `Brief from the creator:\n${j.brief || "Write engaging, honest captions that fit each video."}\n\nWrite one entry for each of these posts (n is the post number; the file name hints at the video's content):\n${todo.map(({ it, i }) => `n=${i + 1} | file: ${it.mediaName} | posting ${fmtLocal(new Date(it.when), j.timezone)}`).join("\n")}`,
          maxTokens: 4000,
          temperature: 0.8,
          shapeHint: `{ "posts": [ { "n": 1, "title": "…", "caption": "…", "hashtags": ["tag"] } ] }`,
        });
        for (const p of data.posts) {
          const it = items[p.n - 1];
          if (!it || it.state !== "new" || !todo.some((t) => t.i === p.n - 1)) continue;
          it.title = p.title.slice(0, 200);
          it.caption = p.caption;
          it.hashtags = [...new Set([...p.hashtags.map((h) => h.replace(/^#+/, "")).filter(Boolean), ...it.hashtags])].slice(0, mk ? MARKET_MAX_HASHTAGS : 30);
          it.state = "written";
        }
      }
      if (items.every((it) => it.state !== "new")) status = "scheduling";
    } else {
      const todo = items.filter((it) => it.state === "written").slice(0, SCHEDULE_BATCH);
      for (const it of todo) {
        try {
          const at = new Date(it.when);
          if (at.getTime() < Date.now() - 60_000) throw new Error(`${fmtLocal(at, j.timezone)} has passed`);
          const mk = (j.market as MarketId | null) ?? null;
          const post = await createPost(userId, {
            title: it.title || it.mediaName,
            baseCaption: it.caption,
            mediaAssetId: it.mediaId,
            timezone: mk ? MARKETS[mk].timeZone : j.timezone,
            market: mk,
            status: "ready",
            // A market post keeps its few local hashtags; the account's generic defaults would push it past the limit.
            targets: accounts.map((acc) => ({ connectionId: acc.id, caption: "", hashtags: mk ? it.hashtags.slice(0, MARKET_MAX_HASHTAGS).map((h) => `#${h}`) : withDefaultHashtags(it.hashtags.map((h) => `#${h}`), acc.settings), privacy: acc.privacy, options: acc.options })),
          });
          it.postId = post.id;
          await queuePost(userId, post.id, { scheduledAt: at });
          it.state = "done";
        } catch (err) {
          const e = err as Error & { details?: unknown };
          it.error = `${e.message}${Array.isArray(e.details) ? ` ${(e.details as string[]).join(" ")}` : ""}`.slice(0, 300);
          it.state = "failed";
        }
      }
      if (items.every((it) => it.state === "done" || it.state === "failed")) status = items.some((it) => it.state === "done") ? "done" : "failed";
    }
  } catch (err) {
    // A failed caption batch (e.g. the AI is unavailable) is retried on the next step; it doesn't fail the job.
    error = (err as Error).message.slice(0, 500);
    logger.warn("publisher job step failed", { jobId: j.id, err: error });
    if ((err as { code?: string }).code === "browser_ai_required") {
      await db.update(schema.publisherJobs).set({ lockedUntil: null }).where(eq(schema.publisherJobs.id, j.id));
      throw err;
    }
  }
  const counts = {
    written: items.filter((it) => it.state !== "new").length,
    scheduled: items.filter((it) => it.state === "done").length,
    failed: items.filter((it) => it.state === "failed").length,
  };
  const [saved] = await db
    .update(schema.publisherJobs)
    .set({ items, status, ...counts, error, lockedUntil: null, updatedAt: new Date() })
    .where(eq(schema.publisherJobs.id, j.id))
    .returning();
  if (status !== j.status && (status === "done" || status === "failed")) await finishJob(saved);
  return publicJob(saved);
}

async function finishJob(j: typeof schema.publisherJobs.$inferSelect) {
  const summary = `${j.scheduled} of ${j.total} posts scheduled${j.failed ? `, ${j.failed} couldn't be scheduled` : ""}.`;
  if (j.messageId) {
    await serviceDb()
      .update(schema.publisherMessages)
      .set({ planStatus: j.failed ? "partial" : "done", result: [{ ok: j.failed === 0, message: summary }] })
      .where(eq(schema.publisherMessages.id, j.messageId));
  }
  await notify(j.userId, { type: j.failed ? "warning" : "success", title: "Bulk schedule finished", body: summary, link: "/publishing" });
}

/** Background: move one running job forward (called from upkeep, so jobs finish with the page closed). */
export async function stepAnyJob() {
  const [j] = await serviceDb()
    .select({ id: schema.publisherJobs.id, userId: schema.publisherJobs.userId })
    .from(schema.publisherJobs)
    .where(and(inArray(schema.publisherJobs.status, ["writing", "scheduling"]), or(isNull(schema.publisherJobs.lockedUntil), lt(schema.publisherJobs.lockedUntil, new Date()))))
    .orderBy(asc(schema.publisherJobs.updatedAt))
    .limit(1);
  if (!j) return 0;
  try {
    await stepJob(j.userId, j.id);
  } catch (err) {
    logger.warn("publisher job background step failed", { jobId: j.id, err: (err as Error).message });
    await serviceDb().update(schema.publisherJobs).set({ lockedUntil: null, updatedAt: sql`now()` }).where(eq(schema.publisherJobs.id, j.id));
  }
  return 1;
}
