import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { fromZonedTime, formatInTimeZone } from "date-fns-tz";
import { schema, serviceDb, withUser } from "../db/client";
import { generatePlain, generateStructured } from "../providers/ai";
import { ApiError, badRequest, notFound } from "../api/errors";
import { PRIVACY_OPTIONS, accountMarket, displayName, isPaused, withDefaultHashtags, type AccountSettings } from "../account-settings";
import { MARKETS, MARKET_IDS, MARKET_MAX_HASHTAGS, nextMarketSlots, type MarketId } from "../markets";
import { cancelPost, createPost, queuePost } from "./publishing";
import { hireTeam } from "./team";
import { allMedia, attachJob, buildBulk, bulkActionSchema, createJob, DAILY_CAP, getJob, MAX_BULK_POSTS, parsePastedRows, publicJob, setJobStatus, startJob, summarizePasted } from "./publisher-bulk";
import { logger } from "../logger";

/**
 * The Publishing Manager: an AI Team member you talk to in the Publishing Center. It reads your
 * connected accounts, media library and queue, and turns commands ("post my latest video on TikTok
 * tomorrow at 6pm") into a plan of concrete actions. Nothing is created or scheduled until you approve
 * the plan; then the normal publishing service does the work, with the same checks as the composer.
 */
export const PUBLISHER_NAME = "Publishing Manager";

type Conn = typeof schema.platformConnections.$inferSelect;
type Media = Pick<typeof schema.mediaAssets.$inferSelect, "id" | "filename" | "kind" | "durationSeconds" | "createdAt" | "folder">;

// ------------------------------------------------------------------ what the AI may propose

const looseString = z.string().trim();
const aiActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("schedule_post"),
    title: looseString.min(1).max(200),
    caption: looseString.max(5000).default(""),
    hashtags: z.array(looseString.max(100)).max(30).default([]),
    mediaId: looseString.nullable().optional(),
    accountIds: z.array(looseString).min(1).max(20),
    when: looseString.min(1).max(40),
    privacy: looseString.max(40).nullable().optional(),
    market: z.enum(MARKET_IDS).nullable().optional(),
  }),
  z.object({
    type: z.literal("save_draft"),
    title: looseString.min(1).max(200),
    caption: looseString.max(5000).default(""),
    hashtags: z.array(looseString.max(100)).max(30).default([]),
    mediaId: looseString.nullable().optional(),
    accountIds: z.array(looseString).max(20).default([]),
    privacy: looseString.max(40).nullable().optional(),
    market: z.enum(MARKET_IDS).nullable().optional(),
  }),
  z.object({ type: z.literal("reschedule_post"), postId: looseString.min(1), when: looseString.min(1).max(40) }),
  z.object({ type: z.literal("cancel_post"), postId: looseString.min(1) }),
  bulkActionSchema,
]);
const aiTurnSchema = z.object({ reply: looseString.min(1).max(4000), actions: z.array(aiActionSchema).max(10).default([]) });

const SHAPE = `{
  "reply": "Short answer to the user (what you plan to do, or the question you need answered)",
  "actions": [
    { "type": "schedule_post", "title": "…", "caption": "…", "hashtags": ["tag"], "mediaId": "<media id>", "accountIds": ["<account id>"], "when": "YYYY-MM-DDTHH:mm, now, or best", "privacy": null, "market": null },
    { "type": "save_draft", "title": "…", "caption": "…", "hashtags": [], "mediaId": "<media id or null>", "accountIds": [], "privacy": null, "market": null },
    { "type": "reschedule_post", "postId": "<post id>", "when": "YYYY-MM-DDTHH:mm or now" },
    { "type": "cancel_post", "postId": "<post id>" },
    { "type": "bulk_schedule", "accountIds": ["<account id>"], "source": "write or pasted", "brief": "how to write the captions (only for write)", "count": 30, "media": { "folder": "<folder>", "newest": null, "all": null, "ids": null }, "repeatMedia": false, "start": "YYYY-MM-DD", "times": ["09:00", "18:00"], "hashtags": [], "privacy": null, "market": null }
  ]
}`;

/** A checked action, with names resolved for display. Stored with the assistant's message. */
export type PlanAccount = { id: string; platform: string; name: string; privacy: string; market?: MarketId | null };
export type PlanAction =
  | { type: "schedule_post" | "save_draft"; title: string; caption: string; hashtags: string[]; mediaId: string | null; mediaName: string | null; accounts: PlanAccount[]; when: string | null; whenLabel: string; market?: MarketId | null }
  | { type: "reschedule_post"; postId: string; postTitle: string; when: string | null; whenLabel: string }
  | { type: "cancel_post"; postId: string; postTitle: string }
  | { type: "bulk_schedule"; jobId: string; source: "pasted" | "write"; count: number; accounts: PlanAccount[]; firstLabel: string; lastLabel: string; brief: string | null; market?: MarketId | null };
export type ActionResult = { ok: boolean; message: string; postId?: string };

// ------------------------------------------------------------------ context

function fallbackPrivacy(platform: string) {
  return platform === "tiktok" ? "SELF_ONLY" : platform === "youtube" ? "private" : "public";
}

/** The account's saved defaults, the same ones the composer starts from. */
function accountDefaults(c: Conn) {
  const p = (c.settings as AccountSettings | null)?.posting ?? {};
  const privacy = p.defaultPrivacy && PRIVACY_OPTIONS[c.platform]?.some((o) => o.value === p.defaultPrivacy) ? p.defaultPrivacy : fallbackPrivacy(c.platform);
  const options: Record<string, unknown> =
    c.platform === "youtube"
      ? { categoryId: p.youtube?.categoryId ?? "22", madeForKids: p.youtube?.madeForKids ?? false }
      : c.platform === "instagram"
        ? { shareToFeed: p.instagram?.shareToFeed ?? true }
        : { disableComment: p.tiktok?.disableComment ?? false, disableDuet: p.tiktok?.disableDuet ?? false, disableStitch: p.tiktok?.disableStitch ?? false, isAiGenerated: p.tiktok?.isAiGenerated ?? false };
  return { privacy, options };
}

async function loadWorkspace(userId: string) {
  return withUser(userId, async (tx) => {
    const conns = await tx.select().from(schema.platformConnections).orderBy(asc(schema.platformConnections.createdAt));
    const media: Media[] = await tx
      .select({ id: schema.mediaAssets.id, filename: schema.mediaAssets.filename, kind: schema.mediaAssets.kind, durationSeconds: schema.mediaAssets.durationSeconds, createdAt: schema.mediaAssets.createdAt, folder: schema.mediaAssets.folder })
      .from(schema.mediaAssets)
      .orderBy(desc(schema.mediaAssets.createdAt))
      .limit(30);
    const posts = await tx
      .select()
      .from(schema.posts)
      .where(inArray(schema.posts.status, ["draft", "needs_review", "ready", "scheduled", "queued", "uploading", "processing", "failed", "requires_user_action", "platform_approval_required"]))
      .orderBy(desc(schema.posts.updatedAt))
      .limit(30);
    const targets = posts.length ? await tx.select().from(schema.postTargets).where(inArray(schema.postTargets.postId, posts.map((p) => p.id))) : [];
    const folders = await tx
      .select({ folder: schema.mediaAssets.folder, n: sql<number>`count(*)::int` })
      .from(schema.mediaAssets)
      .where(inArray(schema.mediaAssets.kind, ["video", "image"]))
      .groupBy(schema.mediaAssets.folder);
    return { conns, media, folders, posts: posts.map((p) => ({ ...p, targets: targets.filter((t) => t.postId === p.id) })) };
  });
}
type Workspace = Awaited<ReturnType<typeof loadWorkspace>>;

const fmtLocal = (d: Date, tz: string) => formatInTimeZone(d, tz, "EEE yyyy-MM-dd HH:mm");

function contextText(ws: Workspace, tz: string, now = new Date()) {
  const lines = [`Now: ${fmtLocal(now, tz)} (${tz}). Interpret every time the user gives in this timezone.`];
  lines.push(
    ws.conns.length
      ? `Connected accounts:\n${ws.conns
          .map((c) => {
            const d = accountDefaults(c);
            const mk = accountMarket(c.settings as AccountSettings);
            return `- id=${c.id} | ${c.platform} "${displayName(c)}"${c.accountHandle ? ` (${c.accountHandle})` : ""} | ${mk ? `registered in ${MARKETS[mk].label}` : "registered country not set"} | default privacy ${d.privacy} | privacy options: ${(PRIVACY_OPTIONS[c.platform] ?? []).map((o) => o.value).join(", ")}${isPaused(c.settings as AccountSettings) ? " | PAUSED (can't publish)" : ""}`;
          })
          .join("\n")}`
      : "Connected accounts: none. Tell the user to connect accounts in Settings → Connections.",
  );
  if (ws.folders.length) lines.push(`Media folders: ${ws.folders.map((f) => `"${f.folder}" (${f.n} files)`).join(", ")}. Total files: ${ws.folders.reduce((a, f) => a + f.n, 0)}.`);
  lines.push(
    ws.media.length
      ? `Media library (newest first, up to 30 shown):\n${ws.media.map((m) => `- id=${m.id} | "${m.filename}" | ${m.kind}${m.durationSeconds ? `, ${Math.round(m.durationSeconds)}s` : ""} | folder ${m.folder} | added ${fmtLocal(m.createdAt, tz)}`).join("\n")}`
      : "Media library: empty. Posts need a video or image: tell the user to upload one in Media Library.",
  );
  if (ws.posts.length) {
    const name = (id: string | null) => {
      const c = ws.conns.find((x) => x.id === id);
      return c ? `${c.platform} "${displayName(c)}"` : "removed account";
    };
    lines.push(
      `Posts in progress (drafts, scheduled, queued, failed):\n${ws.posts
        .map((p) => `- id=${p.id} | "${p.title}" | ${p.status}${p.scheduledAt ? ` for ${fmtLocal(p.scheduledAt, tz)}` : ""} | to ${p.targets.map((t) => `${name(t.connectionId)} (${t.status}${t.lastError ? `: ${t.lastError.slice(0, 80)}` : ""})`).join(", ") || "no accounts"}`)
        .join("\n")}`,
    );
  } else lines.push("Posts in progress: none.");
  return lines.join("\n\n");
}

const SYSTEM = `You are the Publishing Manager on the creator's AI team in VIRAL OS. You manage their publishing schedule across their connected YouTube, TikTok and Instagram accounts.
You can propose these actions: schedule_post (create a post and publish it at a time, or "now"), save_draft, reschedule_post, cancel_post.
Rules:
- Use only the account, media and post ids listed in the workspace. Never invent ids.
- Every post needs a media file. If the user didn't say which and the choice isn't obvious (e.g. "my latest video" = the newest video), ask instead of guessing.
- Times are in the user's timezone. Write "when" as YYYY-MM-DDTHH:mm (24-hour, local) or "now". Never schedule in the past.
- If the user names a platform, use all their accounts on it unless they name one account. If they don't name any account, ask.
- Leave privacy null to use each account's default, unless the user asks for a visibility.
- Write titles and captions in the user's language; keep TikTok and Instagram captions under 2,200 characters and YouTube titles under 100.
- For questions about the schedule, answer from the workspace and return no actions.
- If anything needed is missing or unclear, ask one short question and return no actions.
- For many posts at once (more than 10, up to ${MAX_BULK_POSTS}) use ONE bulk_schedule action instead of many schedule_post actions:
  - source "pasted" when the user pasted a list (one post per line: file | YYYY-MM-DD HH:mm | caption | #hashtags); the server reads the list itself, so don't copy it.
  - source "write" when you should write a different caption and hashtags for every post: put the user's instructions for the captions in "brief", pick the files with "media" (a folder, the newest N, all, or ids), the number of posts in "count", the first day in "start" and the daily posting times in "times".
  - Daily caps per account: TikTok ${DAILY_CAP.tiktok}, YouTube ${DAILY_CAP.youtube}, Instagram ${DAILY_CAP.instagram}. Use fewer daily times if needed and say so.
  - Set "repeatMedia" true only if the user said the same file may be posted more than once.
- Target markets (USA = "us", France = "fr"): set "market" when the user aims posts at the USA or France (an American/US or French audience, "for France", "en France"…), otherwise null.
  - TikTok shows a video first in the country its account was registered in, so use only accounts registered in that country. If none is, say so and ask the user to set each account's country in Settings → Connections → Account settings (or to confirm an account whose country isn't set).
  - Write the title and caption in English (US) for "us" and in French for "fr", for people in that country, and give 3 to ${MARKET_MAX_HASHTAGS} hashtags used there: no generic reach tags (#fyp, #viral, #pourtoi) or shopping tags unless the video sells a product.
  - "when" may be "best": the next peak posting time in that country. Prefer it when the user gives no time. For bulk_schedule with a market, leave "times" empty to use that country's peak times, or give times in that country's own time zone.
- You only propose. The user approves the plan before anything is scheduled, so say "I'll…" and summarize the plan in one or two sentences.`;

// ------------------------------------------------------------------ checking a plan

function resolveWhen(when: string, tz: string, now = new Date()): { at: Date | null; label: string } {
  const w = when.trim();
  if (/^now$/i.test(w)) return { at: null, label: "Now" };
  let at: Date;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(w)) at = new Date(w);
  else {
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})/.exec(w);
    if (!m) throw new Error(`"${w}" isn't a date and time I can use`);
    at = fromZonedTime(`${m[1]}T${m[2].padStart(2, "0")}:${m[3]}:00`, tz);
  }
  if (Number.isNaN(at.getTime())) throw new Error(`"${w}" isn't a date and time I can use`);
  if (at.getTime() < now.getTime() - 60_000) throw new Error(`${fmtLocal(at, tz)} is in the past`);
  return { at, label: fmtLocal(at, tz) };
}

function findAccount(ws: Workspace, ref: string) {
  const r = ref.trim().toLowerCase();
  return (
    ws.conns.find((c) => c.id === ref.trim()) ??
    ws.conns.find((c) => displayName(c).toLowerCase() === r || c.accountHandle?.toLowerCase() === r || c.accountHandle?.toLowerCase() === `@${r}`) ??
    // A bare platform name only when there is exactly one account on it.
    (ws.conns.filter((c) => c.platform === r).length === 1 ? ws.conns.find((c) => c.platform === r) : undefined)
  );
}

/** Turn what the AI proposed into checked actions; anything that can't be done becomes a note instead. */
export function checkPlan(raw: z.infer<typeof aiActionSchema>[], ws: Workspace, tz: string, now = new Date()) {
  const actions: PlanAction[] = [];
  const notes: string[] = [];
  // Times already taken (scheduled posts, and "best" slots picked earlier in this plan), per account.
  const taken = new Map<string, Date[]>();
  for (const p of ws.posts) for (const t of p.targets) if (t.connectionId && t.scheduledAt && ["scheduled", "queued"].includes(t.status)) taken.set(t.connectionId, [...(taken.get(t.connectionId) ?? []), t.scheduledAt]);
  for (const a of raw) {
    if (a.type === "bulk_schedule") continue; // planned separately (needs the whole media library)
    try {
      if (a.type === "schedule_post" || a.type === "save_draft") {
        const media = a.mediaId ? ws.media.find((m) => m.id === a.mediaId) : undefined;
        if (a.mediaId && !media) throw new Error(`the media file for "${a.title}" isn't in your library`);
        if (a.type === "schedule_post" && !media) throw new Error(`"${a.title}" has no media file; tell me which video or image to post`);
        const accounts: PlanAccount[] = [];
        for (const ref of a.accountIds) {
          const c = findAccount(ws, ref);
          if (!c) throw new Error(`I couldn't find the account "${ref}"`);
          if (accounts.some((x) => x.id === c.id)) continue;
          const privacy = a.privacy && PRIVACY_OPTIONS[c.platform]?.some((o) => o.value === a.privacy) ? a.privacy : accountDefaults(c).privacy;
          const mk = accountMarket(c.settings as AccountSettings) ?? null;
          if (a.market && mk && mk !== a.market) throw new Error(`${displayName(c)} is registered in ${MARKETS[mk].label}, so it can't carry "${a.title}" for ${MARKETS[a.market].label}`);
          accounts.push({ id: c.id, platform: c.platform, name: displayName(c), privacy, market: mk });
        }
        if (a.type === "schedule_post" && !accounts.length) throw new Error(`"${a.title}" has no account to post to`);
        let when: { at: Date | null; label: string };
        if (a.type !== "schedule_post") when = { at: null, label: "Draft" };
        else if (/^(best|auto)$/i.test(a.when.trim())) {
          if (!a.market) throw new Error(`for "${a.title}" say which country (USA or France) to pick the best time for, or give a time`);
          const busy = accounts.flatMap((x) => taken.get(x.id) ?? []);
          const [slot] = nextMarketSlots(a.market, now, 1, busy);
          if (!slot) throw new Error(`I couldn't find a free peak time in ${MARKETS[a.market].label} for "${a.title}"`);
          when = { at: new Date(slot.at), label: fmtLocal(new Date(slot.at), tz) };
        } else when = resolveWhen(a.when, tz, now);
        if (when.at) for (const x of accounts) taken.set(x.id, [...(taken.get(x.id) ?? []), when.at]);
        let hashtags = a.hashtags.map((h) => h.replace(/^#+/, "").trim()).filter(Boolean);
        if (a.market && hashtags.length > MARKET_MAX_HASHTAGS) {
          notes.push(`kept the first ${MARKET_MAX_HASHTAGS} hashtags of "${a.title}" (the most for a ${MARKETS[a.market].label} post)`);
          hashtags = hashtags.slice(0, MARKET_MAX_HASHTAGS);
        }
        const marketTime = a.market && when.at ? ` (${formatInTimeZone(when.at, MARKETS[a.market].timeZone, "HH:mm")} in ${MARKETS[a.market].label})` : "";
        actions.push({
          type: a.type,
          title: a.title.slice(0, 200),
          caption: a.caption,
          hashtags,
          mediaId: media?.id ?? null,
          mediaName: media?.filename ?? null,
          accounts,
          when: when.at ? when.at.toISOString() : null,
          whenLabel: when.label + marketTime,
          market: a.market ?? null,
        });
      } else {
        const post = ws.posts.find((p) => p.id === a.postId);
        if (!post) throw new Error(`I couldn't find that post (it may already be published or cancelled)`);
        if (a.type === "cancel_post") actions.push({ type: "cancel_post", postId: post.id, postTitle: post.title });
        else {
          const when = resolveWhen(a.when, tz, now);
          actions.push({ type: "reschedule_post", postId: post.id, postTitle: post.title, when: when.at ? when.at.toISOString() : null, whenLabel: when.label });
        }
      }
    } catch (err) {
      notes.push((err as Error).message);
    }
  }
  return { actions, notes };
}

// ------------------------------------------------------------------ chat

/** The Publishing Manager's team record (hired the first time the chat is used). */
export async function ensurePublisher(userId: string) {
  const find = () => withUser(userId, async (tx) => (await tx.select().from(schema.agents).where(and(eq(schema.agents.team, true), eq(schema.agents.name, PUBLISHER_NAME))))[0]);
  const existing = await find();
  if (existing) return existing;
  await hireTeam(userId, [PUBLISHER_NAME]);
  return (await find())!;
}

export async function listMessages(userId: string, limit = 60) {
  const rows = await serviceDb().select().from(schema.publisherMessages).where(eq(schema.publisherMessages.userId, userId)).orderBy(desc(schema.publisherMessages.createdAt)).limit(limit);
  return rows.reverse();
}

function historyText(rows: Awaited<ReturnType<typeof listMessages>>) {
  return rows
    .slice(-12)
    .map((m) => {
      if (m.role === "user") return `User: ${summarizePasted(m.content, parsePastedRows(m.content)).slice(0, 1500)}`;
      const plan = (m.plan as PlanAction[] | null) ?? [];
      const planText = plan.length ? ` [proposed ${plan.length} action(s): ${plan.map((a) => ("title" in a ? `${a.type} "${a.title}"` : "postTitle" in a ? `${a.type} "${a.postTitle}"` : `bulk_schedule of ${a.count} posts`)).join("; ")}; ${m.planStatus === "done" ? "approved and done" : m.planStatus === "dismissed" ? "dismissed by the user" : m.planStatus === "partial" ? "approved, partly failed" : "waiting for approval"}]` : "";
      return `You: ${m.content}${planText}`;
    })
    .join("\n");
}

// Long enough for a pasted list of 1,000 posts.
const chatInput = z.object({ message: z.string().trim().min(1).max(400_000), timezone: z.string().max(80).optional() });

function validTz(tz: string | undefined, fallback: string) {
  if (!tz) return fallback;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return fallback;
  }
}

async function userTimezone(userId: string, requested?: string) {
  const [p] = await serviceDb().select({ timezone: schema.profiles.timezone }).from(schema.profiles).where(eq(schema.profiles.id, userId));
  return validTz(requested, p?.timezone || "UTC");
}

/** One chat turn: the AI answers and may propose a plan. Both messages are saved only after the AI answered. */
export async function chat(userId: string, raw: unknown) {
  const { message, timezone } = chatInput.parse(raw);
  const tz = await userTimezone(userId, timezone);
  const [ws, history] = await Promise.all([loadWorkspace(userId), listMessages(userId, 20)]);
  const pasted = parsePastedRows(message);
  const prompt = `Workspace:\n${contextText(ws, tz)}\n\nConversation so far:\n${historyText(history) || "(none)"}\n\nUser: ${summarizePasted(message, pasted)}`;

  let reply: string;
  let plan: PlanAction[] = [];
  let provider: string | null = null;
  let pendingJobId: string | null = null;
  try {
    const res = await generateStructured(aiTurnSchema, { system: SYSTEM, prompt, maxTokens: 2500, temperature: 0.3, shapeHint: SHAPE });
    provider = `${res.provider}/${res.model}`;
    const checked = checkPlan(res.data.actions, ws, tz);
    plan = checked.actions;
    reply = res.data.reply;
    // A bulk schedule is planned in full now (every post, its file and time), so the user approves exactly what will happen.
    const bulk = res.data.actions.find((a): a is Extract<typeof a, { type: "bulk_schedule" }> => a.type === "bulk_schedule");
    if (bulk) {
      try {
        const media = await allMedia(userId);
        const built = buildBulk(bulk, { conns: ws.conns, media, pasted, tz, accountDefaults, findAccount: (ref) => findAccount(ws, ref) });
        const job = await createJob(userId, { source: bulk.source, brief: bulk.brief ?? null, tz, accounts: built.accounts, items: built.items, market: built.market });
        pendingJobId = job.id;
        plan.push({
          type: "bulk_schedule",
          jobId: job.id,
          source: bulk.source,
          count: built.items.length,
          accounts: built.accounts.map(({ id, platform, name, privacy, settings }) => ({ id, platform, name, privacy, market: accountMarket(settings) ?? null })),
          firstLabel: fmtLocal(new Date(built.items[0].when), tz),
          lastLabel: fmtLocal(new Date(built.items[built.items.length - 1].when), tz),
          brief: bulk.brief ?? null,
          market: built.market,
        });
      } catch (err) {
        checked.notes.push((err as Error).message);
      }
    }
    if (checked.notes.length) reply += `\n\nI left out what I couldn't do: ${checked.notes.join("; ")}.`;
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== "ai_invalid_output") throw err;
    // The model couldn't produce a valid plan: answer in plain text so the user isn't stuck.
    logger.warn("publisher: structured turn failed", { err: (err as Error).message });
    const res = await generatePlain({ system: `${SYSTEM}\nAnswer in plain text only; you can't propose actions in this reply. If the user asked to schedule something, say exactly what you need to know.`, prompt, maxTokens: 800 });
    reply = res.text;
    provider = `${res.provider}/${res.model}`;
  }

  const db = serviceDb();
  await db.insert(schema.publisherMessages).values({ userId, role: "user", content: message });
  const [assistant] = await db
    .insert(schema.publisherMessages)
    .values({ userId, role: "assistant", content: reply, plan: plan.length ? plan : null, planStatus: plan.length ? "proposed" : null, provider })
    .returning();
  if (pendingJobId) await attachJob(pendingJobId, assistant.id);
  return assistant;
}

async function ownMessage(userId: string, id: string) {
  const [m] = await serviceDb().select().from(schema.publisherMessages).where(and(eq(schema.publisherMessages.id, id), eq(schema.publisherMessages.userId, userId)));
  if (!m) throw notFound("Message");
  return m;
}

/** Carry out a proposed plan, action by action; each one reports its own result. */
export async function approvePlan(userId: string, messageId: string) {
  const m = await ownMessage(userId, messageId);
  if (m.planStatus !== "proposed") throw new ApiError(409, m.planStatus === "dismissed" ? "This plan was dismissed." : "This plan was already carried out.", "plan_closed");
  // Claim it first so a double click can't run it twice.
  const claimed = await serviceDb()
    .update(schema.publisherMessages)
    .set({ planStatus: "partial" })
    .where(and(eq(schema.publisherMessages.id, m.id), eq(schema.publisherMessages.planStatus, "proposed")))
    .returning({ id: schema.publisherMessages.id });
  if (!claimed.length) throw new ApiError(409, "This plan is already being carried out.", "plan_closed");

  const tz = await userTimezone(userId);
  const ws = await loadWorkspace(userId);
  const results: ActionResult[] = [];
  for (const a of (m.plan as PlanAction[]) ?? []) {
    try {
      results.push(await runAction(userId, a, ws, tz));
    } catch (err) {
      const e = err as ApiError & { details?: unknown };
      const details = Array.isArray(e.details) ? ` ${(e.details as string[]).join(" ")}` : "";
      results.push({ ok: false, message: `${e.message}${details}`.slice(0, 600) });
    }
  }
  const status = results.every((r) => r.ok) ? "done" : "partial";
  const [updated] = await serviceDb().update(schema.publisherMessages).set({ planStatus: status, result: results }).where(eq(schema.publisherMessages.id, m.id)).returning();
  return updated;
}

async function runAction(userId: string, a: PlanAction, ws: Workspace, tz: string): Promise<ActionResult> {
  if (a.type === "bulk_schedule") {
    const job = await startJob(userId, a.jobId);
    return { ok: true, message: `Started: ${job.total} posts${job.status === "writing" ? ", writing captions first" : ""}. Progress shows below; you can leave this page and it keeps going.` };
  }
  if (a.type === "cancel_post") {
    await cancelPost(userId, a.postId);
    return { ok: true, message: `Cancelled "${a.postTitle}".`, postId: a.postId };
  }
  if (a.type === "reschedule_post") {
    const at = a.when ? new Date(a.when) : null;
    if (at && at.getTime() < Date.now() - 60_000) throw badRequest(`${a.whenLabel} has passed; ask me again with a new time.`);
    await queuePost(userId, a.postId, { scheduledAt: at });
    return { ok: true, message: at ? `"${a.postTitle}" moved to ${fmtLocal(at, tz)}.` : `"${a.postTitle}" is publishing now.`, postId: a.postId };
  }
  const targets = a.accounts.map((acc) => {
    const c = ws.conns.find((x) => x.id === acc.id);
    if (!c) throw badRequest(`The ${acc.platform} account "${acc.name}" is no longer connected.`);
    const d = accountDefaults(c);
    return {
      connectionId: c.id,
      caption: "",
      // A market post keeps its few local hashtags; the account's generic defaults would push it past the limit.
      hashtags: a.market ? a.hashtags.map((h) => `#${h}`) : withDefaultHashtags(a.hashtags.map((h) => `#${h}`), c.settings as AccountSettings),
      privacy: acc.privacy,
      options: d.options,
    };
  });
  const market = a.market ?? null;
  const post = await createPost(userId, { title: a.title, baseCaption: a.caption, mediaAssetId: a.mediaId, timezone: market ? MARKETS[market].timeZone : tz, market, status: a.type === "save_draft" ? "draft" : "ready", targets });
  if (a.type === "save_draft") return { ok: true, message: `Saved "${a.title}" as a draft.`, postId: post.id };
  const at = a.when ? new Date(a.when) : null;
  if (at && at.getTime() < Date.now() - 60_000) {
    return { ok: false, message: `${a.whenLabel} has passed, so "${a.title}" was saved but not scheduled. Open it to pick a new time.`, postId: post.id };
  }
  try {
    await queuePost(userId, post.id, { scheduledAt: at });
  } catch (err) {
    const e = err as ApiError & { details?: unknown };
    const details = Array.isArray(e.details) ? ` ${(e.details as string[]).join(" ")}` : "";
    return { ok: false, message: `"${a.title}" was saved but not scheduled: ${e.message}${details}`.slice(0, 600), postId: post.id };
  }
  const where = a.accounts.map((x) => `${x.platform} ${x.name}`).join(", ");
  return { ok: true, message: at ? `Scheduled "${a.title}" for ${fmtLocal(at, tz)} on ${where}.` : `"${a.title}" is publishing now on ${where}.`, postId: post.id };
}

export async function dismissPlan(userId: string, messageId: string) {
  const m = await ownMessage(userId, messageId);
  if (m.planStatus !== "proposed") throw new ApiError(409, "This plan can't be dismissed any more.", "plan_closed");
  for (const a of (m.plan as PlanAction[]) ?? []) if (a.type === "bulk_schedule") await setJobStatus(userId, a.jobId, "dismissed").catch(() => null);
  const [updated] = await serviceDb().update(schema.publisherMessages).set({ planStatus: "dismissed" }).where(eq(schema.publisherMessages.id, m.id)).returning();
  return updated;
}

export async function clearChat(userId: string) {
  await serviceDb().delete(schema.publisherMessages).where(eq(schema.publisherMessages.userId, userId));
  return { ok: true };
}

export { getJob, publicJob };
