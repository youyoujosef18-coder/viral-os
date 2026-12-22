import { z } from "zod";

/**
 * Settings each connected account keeps for itself. Shared by the server (validation, publishing,
 * analytics, sync) and the browser (composer defaults, settings dialog). Every field is optional so an
 * account with no saved settings behaves exactly as before.
 */
export const PRIVACY_OPTIONS: Record<string, { value: string; label: string }[]> = {
  youtube: [{ value: "private", label: "Private" }, { value: "unlisted", label: "Unlisted" }, { value: "public", label: "Public" }],
  tiktok: [{ value: "SELF_ONLY", label: "Only me" }, { value: "MUTUAL_FOLLOW_FRIENDS", label: "Friends" }, { value: "FOLLOWER_OF_CREATOR", label: "Followers" }, { value: "PUBLIC_TO_EVERYONE", label: "Everyone" }],
  instagram: [{ value: "public", label: "Public (account visibility applies)" }],
};

export const accountSettingsSchema = z.object({
  /** Nickname shown instead of the platform's account name. */
  label: z.string().trim().max(60).optional(),
  posting: z
    .object({
      /** Hold publishing to this account: posts to it can't be queued and queued ones stop with a message. */
      paused: z.boolean().optional(),
      /** The country the account was registered in on the platform (TikTok shows its videos there first). */
      market: z.enum(["us", "fr"]).optional(),
      defaultPrivacy: z.string().max(40).optional(),
      defaultHashtags: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
      /** Appended to every caption posted to this account (e.g. links, a sign-off). */
      captionFooter: z.string().max(500).optional(),
      youtube: z.object({ categoryId: z.string().regex(/^\d{1,3}$/).optional(), madeForKids: z.boolean().optional() }).optional(),
      tiktok: z
        .object({
          disableComment: z.boolean().optional(),
          disableDuet: z.boolean().optional(),
          disableStitch: z.boolean().optional(),
          isAiGenerated: z.boolean().optional(),
          /** How posts reach TikTok: VIRAL OS's own TikTok app (inbox drafts until it's audited) or Upload-Post. */
          via: z.enum(["app", "upload-post", "lime-social", "zernio"]).optional(),
          /** The Upload-Post profile ("user") this TikTok account is connected to. */
          uploadPostProfile: z.string().trim().max(100).optional(),
          /** The TikTok username this account is connected with in Lime Social. */
          limeSocialUsername: z.string().trim().max(100).optional(),
          /** The TikTok username (or Zernio account id) this account is connected with in Zernio. */
          zernioUsername: z.string().trim().max(100).optional(),
        })
        .optional(),
      instagram: z.object({ shareToFeed: z.boolean().optional() }).optional(),
    })
    .optional(),
  analytics: z
    .object({
      /** Include this account in the automatic background sync (every 6 hours). Manual sync always works. */
      autoSync: z.boolean().optional(),
      /** Count this account in Overview and Analytics totals when no single account is selected. */
      includeInOverview: z.boolean().optional(),
    })
    .optional(),
});

export type AccountSettings = z.infer<typeof accountSettingsSchema>;

export const accountMarket = (s: AccountSettings | null | undefined) => s?.posting?.market;
export const isPaused = (s: AccountSettings | null | undefined) => s?.posting?.paused === true;
export const autoSyncOn = (s: AccountSettings | null | undefined) => s?.analytics?.autoSync !== false;
export const countedInTotals = (s: AccountSettings | null | undefined) => s?.analytics?.includeInOverview !== false;

/** Caption with the account's footer added once. */
export function withFooter(caption: string, s: AccountSettings | null | undefined) {
  const footer = s?.posting?.captionFooter?.trim();
  if (!footer || caption.includes(footer)) return caption;
  return caption.trim() ? `${caption.trimEnd()}\n\n${footer}` : footer;
}

/** Hashtags merged with the account's defaults, without duplicates (case-insensitive). */
export function withDefaultHashtags(tags: string[], s: AccountSettings | null | undefined) {
  const out = [...tags];
  for (const t of s?.posting?.defaultHashtags ?? []) {
    const tag = t.startsWith("#") ? t : `#${t}`;
    if (!out.some((x) => x.toLowerCase().replace(/^#/, "") === tag.toLowerCase().slice(1))) out.push(tag);
  }
  return out.slice(0, 30);
}

export function displayName(c: { accountName: string | null; accountHandle: string | null; settings?: AccountSettings | null }) {
  return c.settings?.label || c.accountName || c.accountHandle || "Account";
}
