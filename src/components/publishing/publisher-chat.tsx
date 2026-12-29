"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Ban, CalendarClock, Check, CircleAlert, ExternalLink, FileText, Film, Send, Trash2, X } from "lucide-react";
import { api, errorText } from "@/lib/client/api";
import { useAction, useApiQuery } from "@/lib/client/hooks";
import { Button, ConfirmDialog, ErrorState, Panel, SkeletonRows, Textarea } from "@/components/ui/primitives";
import { PlatformMark } from "@/components/ui/domain";
import { PRIVACY_OPTIONS } from "@/lib/account-settings";
import { cn, fmtRelative } from "@/lib/client/utils";
import { MarketFlag } from "@/components/ui/market-flag";
import { MARKETS, type MarketId } from "@/lib/markets";

type PlanAccount = { id: string; platform: string; name: string; privacy: string; market?: MarketId | null };
type PlanAction =
  | { type: "schedule_post" | "save_draft"; title: string; caption: string; hashtags: string[]; mediaId: string | null; mediaName: string | null; accounts: PlanAccount[]; when: string | null; whenLabel: string; market?: MarketId | null }
  | { type: "reschedule_post"; postId: string; postTitle: string; when: string | null; whenLabel: string }
  | { type: "cancel_post"; postId: string; postTitle: string }
  | { type: "bulk_schedule"; jobId: string; source: "pasted" | "write"; count: number; accounts: PlanAccount[]; firstLabel: string; lastLabel: string; brief: string | null; market?: MarketId | null };
type Job = {
  id: string;
  status: "proposed" | "writing" | "scheduling" | "done" | "failed" | "cancelled" | "dismissed";
  source: "pasted" | "write";
  total: number;
  written: number;
  scheduled: number;
  failed: number;
  error: string | null;
  preview: { title: string; caption: string; hashtags: string[]; mediaName: string; when: string }[];
  failures: { mediaName: string; when: string; error?: string }[];
  timezone: string;
  market: MarketId | null;
};
type ActionResult = { ok: boolean; message: string; postId?: string };
type Message = { id: string; role: "user" | "assistant"; content: string; plan: PlanAction[] | null; planStatus: "proposed" | "done" | "dismissed" | "partial" | null; result: ActionResult[] | null; provider: string | null; createdAt: string };
type ChatData = { agent: { id: string; name: string; enabled: boolean }; messages: Message[] };

const EXAMPLES = [
  "Schedule my newest video on TikTok tomorrow at 18:00",
  "Schedule my 30 newest videos on TikTok, 2 a day from tomorrow at 09:00 and 18:00, with a different caption and hashtags for each",
  "Schedule my 10 newest videos for France on TikTok at the best French times, with French captions",
  "Post my latest video to YouTube as unlisted now",
  "What's scheduled this week?",
  "Move my next scheduled post to Friday at 9:00",
];

const privacyLabel = (platform: string, value: string) => PRIVACY_OPTIONS[platform]?.find((o) => o.value === value)?.label ?? value;

/** The Publishing Manager's face: the head and shoulders of their AI Team office sprite. */
function Avatar({ size = 32 }: { size?: number }) {
  const k = size / 16;
  return (
    <span
      aria-hidden
      className="inline-block shrink-0 overflow-hidden rounded-md border border-line-soft bg-[#2a2540]"
      style={{ width: size, height: size, backgroundImage: "url(/office/characters/publisher.png)", backgroundSize: `${128 * k}px ${96 * k}px`, backgroundPosition: `0 ${-2 * k}px`, imageRendering: "pixelated" }}
    />
  );
}

/**
 * The Publishing Manager chat in the Publishing Center. Commands become a plan of posts to create,
 * schedule, move or cancel; nothing happens until the user approves the plan.
 */
export function PublisherChat({ onOpenPost }: { onOpenPost: (postId: string) => void }) {
  const qc = useQueryClient();
  const data = useApiQuery<ChatData>(["publisher"], "/api/v1/publisher");
  const [text, setText] = React.useState("");
  const [pending, setPending] = React.useState<string | null>(null);
  const [confirmClear, setConfirmClear] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const messages = data.data?.messages ?? [];

  React.useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending]);

  const send = async (message: string) => {
    const m = message.trim();
    if (!m || pending) return;
    setPending(m);
    setText("");
    try {
      await api.post("/api/v1/publisher/chat", { message: m, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      await qc.invalidateQueries({ queryKey: ["publisher"] });
    } catch (err) {
      setText(m);
      toast.error(errorText(err));
    } finally {
      setPending(null);
    }
  };

  const approve = useAction((id: string) => api.post<Message>(`/api/v1/publisher/messages/${id}/approve`), {
    invalidate: [["publisher"], ["posts"]],
    success: (m) => (m.planStatus === "done" ? "Done: the plan was carried out" : "Some steps need your attention"),
  });
  const dismiss = useAction((id: string) => api.post(`/api/v1/publisher/messages/${id}/dismiss`), { invalidate: [["publisher"]] });
  const clear = useAction(() => api.del("/api/v1/publisher"), { invalidate: [["publisher"]], success: "Chat cleared" });

  return (
    <Panel className="mb-5 p-0">
      <div className="flex items-center gap-3 border-b border-line-soft px-4 py-3">
        <Avatar size={36} />
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">Publishing Manager</h2>
          <p className="text-xs text-muted">Tell me what to post, where and when. I prepare a plan from your accounts and media library; nothing is scheduled until you approve it.</p>
        </div>
        {messages.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setConfirmClear(true)}>
            <Trash2 /> Clear chat
          </Button>
        )}
      </div>

      <div ref={scrollRef} className="max-h-[440px] min-h-40 space-y-3 overflow-y-auto px-4 py-3" aria-live="polite">
        {data.isLoading ? (
          <SkeletonRows rows={3} />
        ) : data.error ? (
          <ErrorState error={data.error} onRetry={() => data.refetch()} />
        ) : messages.length === 0 && !pending ? (
          <div className="py-4 text-[13px] text-muted">
            <p>Try one of these, or write your own command. For up to 1,000 posts at once, ask me to write a different caption for each, or paste a list with one post per line: <code className="rounded bg-ink-2 px-1">file.mp4 | 2026-12-20 18:00 | caption | #tag #tag</code> (add a line above it saying which accounts).</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {EXAMPLES.map((e) => (
                <button key={e} type="button" onClick={() => send(e)} className="rounded-full border border-line-soft px-3 py-1 text-xs text-fg hover:border-violet hover:bg-violet/10">
                  {e}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="flex justify-end">
                <p className="max-w-[80%] whitespace-pre-wrap rounded-lg bg-violet/15 px-3 py-2 text-[13px]">{m.content}</p>
              </div>
            ) : (
              <div key={m.id} className="flex gap-2.5">
                <Avatar size={28} />
                <div className="min-w-0 max-w-[88%] flex-1 space-y-2">
                  <p className="whitespace-pre-wrap text-[13px] leading-relaxed">{m.content}</p>
                  {m.plan && m.plan.length > 0 && (
                    <PlanCard
                      m={m}
                      onApprove={() => approve.mutate(m.id)}
                      onDismiss={() => dismiss.mutate(m.id)}
                      approving={approve.isPending && approve.variables === m.id}
                      onOpenPost={onOpenPost}
                    />
                  )}
                  <p className="text-[11px] text-faint">{fmtRelative(m.createdAt)}{m.provider ? ` · ${m.provider}` : ""}</p>
                </div>
              </div>
            ),
          )
        )}
        {pending && (
          <>
            <div className="flex justify-end">
              <p className="max-w-[80%] whitespace-pre-wrap rounded-lg bg-violet/15 px-3 py-2 text-[13px]">{pending}</p>
            </div>
            <div className="flex items-center gap-2.5 text-[13px] text-muted">
              <Avatar size={28} />
              <span className="animate-pulse">Checking your accounts and media and preparing a plan…</span>
            </div>
          </>
        )}
      </div>

      <form
        className="flex items-end gap-2 border-t border-line-soft px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text);
        }}
      >
        <label htmlFor="publisher-input" className="sr-only">Command for the Publishing Manager</label>
        <Textarea
          id="publisher-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(text);
            }
          }}
          rows={2}
          maxLength={400_000}
          placeholder="e.g. Schedule launch.mp4 on TikTok tomorrow at 18:00 with the caption… Or paste a list, one post per line: file.mp4 | 2026-12-20 18:00 | caption | #tag #tag"
          className="min-h-12 flex-1 resize-none"
          disabled={!!pending}
        />
        <Button type="submit" variant="primary" loading={!!pending} disabled={!text.trim()}>
          <Send /> Send
        </Button>
      </form>
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear the chat?"
        description="The conversation is deleted. Posts that were already created or scheduled stay as they are."
        confirmLabel="Clear chat"
        loading={clear.isPending}
        onConfirm={() => {
          clear.mutate(undefined);
          setConfirmClear(false);
        }}
      />
    </Panel>
  );
}

function PlanCard({ m, onApprove, onDismiss, approving, onOpenPost }: { m: Message; onApprove: () => void; onDismiss: () => void; approving: boolean; onOpenPost: (id: string) => void }) {
  const plan = m.plan ?? [];
  const results = m.result ?? [];
  const open = m.planStatus === "proposed";
  return (
    <div className={cn("rounded-lg border p-3", open ? "border-violet/40 bg-violet/5" : "border-line-soft bg-panel")}>
      <p className="mb-2 text-xs font-medium text-muted">
        {open ? `Plan: ${plan.length} step${plan.length > 1 ? "s" : ""} waiting for your approval` : m.planStatus === "dismissed" ? "Plan dismissed" : m.planStatus === "done" ? "Plan carried out" : "Plan carried out with problems"}
      </p>
      <ol className="space-y-2">
        {plan.map((a, i) => {
          if (a.type === "bulk_schedule" && !open && m.planStatus !== "dismissed")
            return (
              <li key={i} className="rounded-md border border-line-soft bg-ink-2/40 p-2.5 text-[13px]">
                <BulkSummary a={a} />
                <BulkProgress jobId={a.jobId} onOpenPost={onOpenPost} />
              </li>
            );
          const r = results[i];
          return (
            <li key={i} className="rounded-md border border-line-soft bg-ink-2/40 p-2.5 text-[13px]">
              <div className="flex items-start gap-2">
                {a.type === "cancel_post" ? <Ban className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden /> : a.type === "save_draft" ? <FileText className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden /> : <CalendarClock className="mt-0.5 size-4 shrink-0 text-violet-soft" aria-hidden />}
                <div className="min-w-0 flex-1">
                  {a.type === "schedule_post" || a.type === "save_draft" ? (
                    <>
                      <p className="font-medium">
                        {a.market && <MarketFlag market={a.market} className="mr-1.5 h-3 w-[18px]" />}
                        {a.type === "save_draft" ? "Save draft" : a.when ? "Schedule" : "Publish now"}{a.market ? ` for ${MARKETS[a.market].label}` : ""}: {a.title}
                        {a.type === "schedule_post" && a.when && <span className="font-normal text-muted"> · {a.whenLabel}</span>}
                      </p>
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        {a.accounts.map((acc) => (
                          <AccountChip key={acc.id} acc={acc} market={a.market ?? null} />
                        ))}
                      </div>
                      {a.mediaName && (
                        <p className="mt-1 flex items-center gap-1 text-xs text-muted">
                          <Film className="size-3.5" aria-hidden /> {a.mediaName}
                        </p>
                      )}
                      {a.caption && <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-xs text-muted">{a.caption}</p>}
                      {a.hashtags.length > 0 && <p className="mt-0.5 text-xs text-violet-soft">{a.hashtags.map((h) => `#${h}`).join(" ")}</p>}
                    </>
                  ) : a.type === "reschedule_post" ? (
                    <p className="font-medium">
                      Move &ldquo;{a.postTitle}&rdquo; to <span className="font-normal">{a.whenLabel}</span>
                    </p>
                  ) : a.type === "cancel_post" ? (
                    <p className="font-medium">Cancel &ldquo;{a.postTitle}&rdquo;</p>
                  ) : a.type === "bulk_schedule" ? (
                    <BulkSummary a={a} />
                  ) : null}
                  {r && (
                    <p className={cn("mt-1.5 flex items-start gap-1 text-xs", r.ok ? "text-success" : "text-danger")}>
                      {r.ok ? <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden /> : <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
                      <span className="flex-1">{r.message}</span>
                      {r.postId && (
                        <button type="button" onClick={() => onOpenPost(r.postId!)} className="inline-flex shrink-0 items-center gap-0.5 text-violet-soft underline">
                          Open <ExternalLink className="size-3" aria-hidden />
                        </button>
                      )}
                    </p>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {open && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="primary" onClick={onApprove} loading={approving}>
            <Check /> Approve and run
          </Button>
          <Button size="sm" variant="ghost" onClick={onDismiss} disabled={approving}>
            <X /> Dismiss
          </Button>
        </div>
      )}
    </div>
  );
}

/** An account in a plan: its country, and a warning when a market post goes to one whose country isn't set. */
function AccountChip({ acc, market }: { acc: PlanAccount; market: MarketId | null }) {
  return (
    <span className="inline-flex items-center gap-1 rounded border border-line-soft px-1.5 py-0.5 text-xs">
      <PlatformMark platform={acc.platform} /> {acc.name}
      {acc.market && <MarketFlag market={acc.market} className="h-2.5 w-[15px]" />}
      <span className="text-faint">({privacyLabel(acc.platform, acc.privacy)})</span>
      {market && !acc.market && <span className="text-warning" title={`Set this account's country in Settings → Connections → Account settings`}>· country not set</span>}
    </span>
  );
}

function BulkSummary({ a }: { a: Extract<PlanAction, { type: "bulk_schedule" }> }) {
  return (
    <div>
      <p className="font-medium">
        {a.market && <MarketFlag market={a.market} className="mr-1.5 h-3 w-[18px]" />}
        Bulk schedule{a.market ? ` for ${MARKETS[a.market].label}` : ""}: {a.count} posts, {a.source === "write" ? `each with its own caption and hashtags written by me${a.market ? ` in ${MARKETS[a.market].language}` : ""}` : "captions and hashtags from your list"}
      </p>
      <p className="mt-0.5 text-xs text-muted">
        {a.firstLabel} → {a.lastLabel}
      </p>
      <div className="mt-1 flex flex-wrap gap-1.5">
        {a.accounts.map((acc) => (
          <AccountChip key={acc.id} acc={acc} market={a.market ?? null} />
        ))}
      </div>
      {a.brief && <p className="mt-1 text-xs text-muted">Caption brief: {a.brief}</p>}
      <BulkPreview jobId={a.jobId} />
    </div>
  );
}

function BulkPreview({ jobId }: { jobId: string }) {
  const job = useApiQuery<Job>(["publisher-job", jobId], `/api/v1/publisher/jobs/${jobId}`);
  const first = job.data?.preview ?? [];
  if (!first.length) return null;
  return (
    <details className="mt-1.5 text-xs">
      <summary className="cursor-pointer text-violet-soft">First {first.length} posts</summary>
      <ul className="mt-1 space-y-1">
        {first.map((p, i) => (
          <li key={i} className="rounded border border-line-soft px-2 py-1">
            <span className="text-muted">{new Date(p.when).toLocaleString()} · {p.mediaName}</span>
            {p.caption ? <span className="block line-clamp-2 whitespace-pre-wrap">{p.caption}</span> : <span className="block text-faint">Caption written after you approve</span>}
            {p.hashtags.length > 0 && <span className="block text-violet-soft">{p.hashtags.map((h) => `#${h}`).join(" ")}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Live progress of a running bulk schedule; while this page is open it also does the work, a batch at a time. */
function BulkProgress({ jobId, onOpenPost }: { jobId: string; onOpenPost: (id: string) => void }) {
  void onOpenPost;
  const qc = useQueryClient();
  const job = useApiQuery<Job>(["publisher-job", jobId], `/api/v1/publisher/jobs/${jobId}`);
  const status = job.data?.status;
  const running = status === "writing" || status === "scheduling";
  React.useEffect(() => {
    if (!running) return;
    let alive = true;
    (async () => {
      let wait = 300;
      while (alive) {
        try {
          const next = await api.post<Job>(`/api/v1/publisher/jobs/${jobId}/step`);
          qc.setQueryData(["publisher-job", jobId], next);
          if (next.status !== "writing" && next.status !== "scheduling") {
            qc.invalidateQueries({ queryKey: ["posts"] });
            qc.invalidateQueries({ queryKey: ["publisher"] });
            break;
          }
          wait = next.error ? 15_000 : 300;
        } catch {
          wait = 15_000;
        }
        await new Promise((r) => setTimeout(r, wait));
      }
    })();
    return () => {
      alive = false;
    };
  }, [running, jobId, qc]);
  const cancel = useAction(() => api.post(`/api/v1/publisher/jobs/${jobId}/cancel`), { invalidate: [["publisher-job", jobId]], success: "Stopped. Posts already scheduled stay scheduled." });
  const j = job.data;
  if (!j) return null;
  const pct = Math.round(((j.status === "writing" ? j.written / 2 : j.total / 2 + (j.scheduled + j.failed) / 2) / Math.max(1, j.total)) * 100);
  return (
    <div className="mt-2 space-y-1.5">
      <div className="h-2 overflow-hidden rounded bg-ink-2" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Bulk schedule progress">
        <div className={cn("h-full transition-all", j.status === "failed" || j.status === "cancelled" ? "bg-danger" : "bg-violet")} style={{ width: `${j.status === "done" ? 100 : pct}%` }} />
      </div>
      <p className="text-xs text-muted">
        {j.status === "writing" && `Writing captions: ${j.written} of ${j.total}`}
        {j.status === "scheduling" && `Scheduling: ${j.scheduled + j.failed} of ${j.total}`}
        {j.status === "done" && `Done: ${j.scheduled} of ${j.total} scheduled${j.failed ? `, ${j.failed} couldn't be scheduled` : ""}`}
        {j.status === "failed" && `None of the ${j.total} posts could be scheduled`}
        {j.status === "cancelled" && `Stopped: ${j.scheduled} scheduled before stopping`}
        {j.error && running && ` · Last batch failed, retrying: ${j.error}`}
      </p>
      {j.failures.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-danger">Posts that couldn&apos;t be scheduled</summary>
          <ul className="mt-1 space-y-0.5">
            {j.failures.map((f, i) => <li key={i}>{new Date(f.when).toLocaleString()} · {f.mediaName}: {f.error}</li>)}
          </ul>
        </details>
      )}
      {running && (
        <Button size="sm" variant="ghost" onClick={() => cancel.mutate(undefined)} loading={cancel.isPending}>
          <Ban /> Stop
        </Button>
      )}
    </div>
  );
}
