"use client";

import * as React from "react";
import { api } from "@/lib/client/api";
import { useAction, type Connection } from "@/lib/client/hooks";
import { PRIVACY_OPTIONS, type AccountSettings } from "@/lib/account-settings";
import { Button, Dialog, Field, Input, Select, Switch, Textarea } from "@/components/ui/primitives";

/** A switch with its label shown next to it. */
function Toggle({ checked, onCheckedChange, label }: { checked: boolean; onCheckedChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex items-start gap-3 text-[13px] leading-snug">
      <Switch checked={checked} onCheckedChange={onCheckedChange} label={label} />
      <span className="pt-0.5">{label}</span>
    </label>
  );
}

const YT_CATEGORIES: [string, string][] = [["22", "People & Blogs"], ["27", "Education"], ["24", "Entertainment"], ["26", "Howto & Style"], ["28", "Science & Technology"], ["20", "Gaming"], ["10", "Music"], ["17", "Sports"], ["19", "Travel & Events"], ["1", "Film & Animation"], ["2", "Autos & Vehicles"], ["15", "Pets & Animals"], ["25", "News & Politics"], ["23", "Comedy"], ["29", "Nonprofits & Activism"]];

/** One connected account's own settings: name, posting defaults, pause, analytics. */
export function AccountSettingsDialog({ connection, onClose }: { connection: Connection | null; onClose: () => void }) {
  if (!connection) return null;
  // Keyed so each account opens with its own saved values.
  return <AccountSettingsForm key={connection.id} connection={connection} onClose={onClose} />;
}

function AccountSettingsForm({ connection, onClose }: { connection: Connection; onClose: () => void }) {
  const [s, setS] = React.useState<AccountSettings>(() => connection.settings ?? {});
  const [tags, setTags] = React.useState(() => (connection.settings?.posting?.defaultHashtags ?? []).map((t) => (t.startsWith("#") ? t : `#${t}`)).join(" "));
  const save = useAction((next: AccountSettings) => api.patch(`/api/v1/connections/${connection.id}`, { settings: next }), {
    invalidate: [["connections"], ["overview"], ["analytics-content"]],
    success: "Account settings saved",
    onSuccess: onClose,
  });
  const p = connection.platform;
  const posting = s.posting ?? {};
  const analytics = s.analytics ?? {};
  const setPosting = (patch: Partial<NonNullable<AccountSettings["posting"]>>) => setS((v) => ({ ...v, posting: { ...v.posting, ...patch } }));
  const setAnalytics = (patch: Partial<NonNullable<AccountSettings["analytics"]>>) => setS((v) => ({ ...v, analytics: { ...v.analytics, ...patch } }));
  const name = connection.accountName ?? connection.accountHandle ?? "this account";

  const submit = () => {
    const hashtags = tags.split(/[\s,]+/).map((t) => t.replace(/^#+/, "").trim()).filter(Boolean).slice(0, 30);
    save.mutate({ ...s, label: s.label?.trim() || undefined, posting: { ...posting, defaultHashtags: hashtags } });
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Account settings: ${name}`}
      description="These settings apply only to this account."
      wide
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" onClick={submit} loading={save.isPending}>Save settings</Button></>}
    >
      <div className="space-y-6">
        <section className="space-y-3">
          <h3 className="text-[13px] font-semibold">Name</h3>
          <Field label="Nickname" htmlFor="acct-label" hint="Shown instead of the platform name across VIRAL OS, e.g. “Main channel” or “Client: Bakery”.">
            <Input id="acct-label" maxLength={60} value={s.label ?? ""} placeholder={name} onChange={(e) => setS((v) => ({ ...v, label: e.target.value }))} />
          </Field>
        </section>

        <section className="space-y-3 border-t border-line-soft pt-5">
          <h3 className="text-[13px] font-semibold">Posting</h3>
          <Toggle checked={!!posting.paused} onCheckedChange={(v) => setPosting({ paused: v })} label="Pause publishing to this account (queued posts stop with a message until you resume)" />
          <Field label="Country the account was registered in" htmlFor="acct-market" hint="TikTok shows an account's videos first in the country it was created in (phone SIM and network at sign-up), whatever is set here. Set it to match, so USA or France posts only go to the right accounts.">
            <Select id="acct-market" className="w-64" value={posting.market ?? ""} onChange={(e) => setPosting({ market: (e.target.value || undefined) as "us" | "fr" | undefined })}>
              <option value="">Not set / other country</option>
              <option value="us">🇺🇸 USA</option>
              <option value="fr">🇫🇷 France</option>
            </Select>
          </Field>
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Default visibility" htmlFor="acct-privacy" hint="Pre-selected when you add this account to a post.">
              <Select id="acct-privacy" value={posting.defaultPrivacy ?? ""} onChange={(e) => setPosting({ defaultPrivacy: e.target.value || undefined })}>
                <option value="">App default</option>
                {(PRIVACY_OPTIONS[p] ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </Field>
            <Field label="Default hashtags" htmlFor="acct-tags" hint="Added to every post for this account (up to 30).">
              <Input id="acct-tags" value={tags} placeholder="#espresso #coffee" onChange={(e) => setTags(e.target.value)} />
            </Field>
          </div>
          <Field label="Caption footer" htmlFor="acct-footer" hint="Appended to every caption posted to this account, e.g. links or a sign-off.">
            <Textarea id="acct-footer" maxLength={500} value={posting.captionFooter ?? ""} onChange={(e) => setPosting({ captionFooter: e.target.value })} />
          </Field>
          {p === "youtube" && (
            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Default category" htmlFor="acct-cat">
                <Select id="acct-cat" value={posting.youtube?.categoryId ?? ""} onChange={(e) => setPosting({ youtube: { ...posting.youtube, categoryId: e.target.value || undefined } })}>
                  <option value="">App default (People & Blogs)</option>
                  {YT_CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </Select>
              </Field>
              <div className="md:pt-7"><Toggle checked={!!posting.youtube?.madeForKids} onCheckedChange={(v) => setPosting({ youtube: { ...posting.youtube, madeForKids: v } })} label="Videos are made for kids" /></div>
            </div>
          )}
          {p === "tiktok" && (
            <div className="grid gap-4 rounded-md border border-line-soft p-3 md:grid-cols-2">
              <Field label="How posts reach TikTok" htmlFor="acct-tt-via" hint={posting.tiktok?.via === "zernio" ? "Free for 2 accounts, unlimited posts. Publishes publicly at the scheduled time through Zernio's TikTok app. Needs a Zernio API key in the owner console and this TikTok account connected in Zernio." : posting.tiktok?.via === "lime-social" ? "Free. Publishes publicly at the scheduled time through Lime Social's TikTok app. Needs a Lime Social API key in the owner console and this TikTok account connected in Lime Social." : posting.tiktok?.via === "upload-post" ? "Publishes publicly at the scheduled time through Upload-Post's TikTok-approved app (paid plan). Needs an Upload-Post API key in the owner console and this TikTok account connected there." : "VIRAL OS's own TikTok app. Until TikTok approves it, videos land in your TikTok inbox as drafts you post from the app (or post as \"Only me\" on a private account)."}>
                <Select
                  id="acct-tt-via"
                  value={posting.tiktok?.via ?? "app"}
                  onChange={(e) => {
                    const via = e.target.value as "app" | "upload-post" | "lime-social" | "zernio";
                    // Public posting is the point of Upload-Post, so start from "Everyone" unless a visibility was chosen.
                    setPosting({ tiktok: { ...posting.tiktok, via }, ...(via !== "app" && !posting.defaultPrivacy ? { defaultPrivacy: "PUBLIC_TO_EVERYONE" } : {}) });
                  }}
                >
                  <option value="app">VIRAL OS TikTok app (inbox drafts for now)</option>
                  <option value="zernio">Zernio (free for 2 accounts, publishes automatically)</option>
                  <option value="lime-social">Lime Social (free, publishes automatically)</option>
                  <option value="upload-post">Upload-Post (paid, publishes automatically)</option>
                </Select>
              </Field>
              {posting.tiktok?.via === "zernio" && (
                <Field label="TikTok username in Zernio" htmlFor="acct-tt-zernio" hint="The TikTok account's @username as it appears in Zernio after you connect it.">
                  <Input id="acct-tt-zernio" maxLength={100} value={posting.tiktok?.zernioUsername ?? ""} placeholder="e.g. jooe424" onChange={(e) => setPosting({ tiktok: { ...posting.tiktok, zernioUsername: e.target.value } })} />
                </Field>
              )}
              {posting.tiktok?.via === "lime-social" && (
                <Field label="TikTok username in Lime Social" htmlFor="acct-tt-lime" hint="The TikTok account's @username as it appears in Lime Social's dashboard after you connect it.">
                  <Input id="acct-tt-lime" maxLength={100} value={posting.tiktok?.limeSocialUsername ?? ""} placeholder="e.g. gte_process" onChange={(e) => setPosting({ tiktok: { ...posting.tiktok, limeSocialUsername: e.target.value } })} />
                </Field>
              )}
              {posting.tiktok?.via === "upload-post" && (
                <Field label="Upload-Post profile name" htmlFor="acct-tt-profile" hint="The profile you connected this TikTok account to in Upload-Post's dashboard (Manage Users).">
                  <Input id="acct-tt-profile" maxLength={100} value={posting.tiktok?.uploadPostProfile ?? ""} placeholder="e.g. joe" onChange={(e) => setPosting({ tiktok: { ...posting.tiktok, uploadPostProfile: e.target.value } })} />
                </Field>
              )}
            </div>
          )}
          {p === "tiktok" && (
            <div className="grid gap-3 md:grid-cols-2">
              <Toggle checked={!!posting.tiktok?.disableComment} onCheckedChange={(v) => setPosting({ tiktok: { ...posting.tiktok, disableComment: v } })} label="Turn off comments" />
              <Toggle checked={!!posting.tiktok?.disableDuet} onCheckedChange={(v) => setPosting({ tiktok: { ...posting.tiktok, disableDuet: v } })} label="Turn off Duet" />
              <Toggle checked={!!posting.tiktok?.disableStitch} onCheckedChange={(v) => setPosting({ tiktok: { ...posting.tiktok, disableStitch: v } })} label="Turn off Stitch" />
              <Toggle checked={!!posting.tiktok?.isAiGenerated} onCheckedChange={(v) => setPosting({ tiktok: { ...posting.tiktok, isAiGenerated: v } })} label="Label posts as AI-generated" />
            </div>
          )}
          {p === "instagram" && (
            <Toggle checked={posting.instagram?.shareToFeed !== false} onCheckedChange={(v) => setPosting({ instagram: { ...posting.instagram, shareToFeed: v } })} label="Share Reels to the main feed" />
          )}
        </section>

        <section className="space-y-3 border-t border-line-soft pt-5">
          <h3 className="text-[13px] font-semibold">Analytics</h3>
          <Toggle checked={analytics.autoSync !== false} onCheckedChange={(v) => setAnalytics({ autoSync: v })} label="Sync stats automatically every 6 hours (Sync now always works)" />
          <Toggle checked={analytics.includeInOverview !== false} onCheckedChange={(v) => setAnalytics({ includeInOverview: v })} label="Count this account in Overview and Analytics totals" />
        </section>
      </div>
    </Dialog>
  );
}
