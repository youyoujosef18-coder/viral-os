"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, CircleAlert, ExternalLink, MonitorPlay, Pencil, Play, RotateCw, Scissors, Send, Trash2, X, FileText } from "lucide-react";
import { api, errorText } from "@/lib/client/api";
import { useAction, useApiQuery } from "@/lib/client/hooks";
import { Button, ConfirmDialog, ErrorState, Panel, SkeletonRows, Textarea } from "@/components/ui/primitives";
import { cn, fmtRelative } from "@/lib/client/utils";

type PlanAction =
  | { type: "clip_video"; assetId: string; videoName: string; count: number; minSeconds: number; maxSeconds: number; transcript: "auto" | "none"; aspect: string; captions: boolean }
  | { type: "clip_youtube"; url: string; count: number; minSeconds: number; maxSeconds: number }
  | { type: "edit_clip"; clipId: string; clipTitle: string; summary: string }
  | { type: "render_clip" | "clip_to_post" | "delete_clip"; clipId: string; clipTitle: string }
  | { type: "retry_job"; jobId: string; jobName: string };
type ActionResult = { ok: boolean; message: string; jobId?: string; clipId?: string; postId?: string };
type Message = { id: string; role: "user" | "assistant"; content: string; plan: PlanAction[] | null; planStatus: "proposed" | "done" | "dismissed" | "partial" | null; result: ActionResult[] | null; provider: string | null; createdAt: string };
type ChatData = { agent: { id: string; name: string; enabled: boolean }; messages: Message[] };

const EXAMPLES = [
  "Make 6 short clips from my newest video",
  "Clip this YouTube video into 5 clips: https://www.youtube.com/watch?v=…",
  "Which of my clips are best to post first?",
  "Give clip 1 a stronger hook and title, then render it",
  "Turn my rendered clips into draft posts",
];

/** The Clip Producer's face: the head and shoulders of their AI Team office sprite. */
function Avatar({ size = 32 }: { size?: number }) {
  const k = size / 16;
  return (
    <span
      aria-hidden
      className="inline-block shrink-0 overflow-hidden rounded-md border border-line-soft bg-[#2a2540]"
      style={{ width: size, height: size, backgroundImage: "url(/office/characters/clipper.png)", backgroundSize: `${128 * k}px ${96 * k}px`, backgroundPosition: `0 ${-2 * k}px`, imageRendering: "pixelated" }}
    />
  );
}

/**
 * The Clip Producer chat in Clip Studio. Commands become a plan of clip jobs to start and clips to edit,
 * render, post or delete; nothing happens until the user approves the plan.
 */
export function ClipChat({ onOpenJob }: { onOpenJob: (jobId: string) => void }) {
  const qc = useQueryClient();
  const data = useApiQuery<ChatData>(["clip-chat"], "/api/v1/clips/assistant");
  const [text, setText] = React.useState("");
  const [pending, setPending] = React.useState<string | null>(null);
  const [confirmClear, setConfirmClear] = React.useState(false);
  const [open, setOpen] = React.useState(true);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const messages = data.data?.messages ?? [];

  React.useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending, open]);

  const send = async (message: string) => {
    const m = message.trim();
    if (!m || pending) return;
    setPending(m);
    setText("");
    try {
      await api.post("/api/v1/clips/assistant/chat", { message: m });
      await qc.invalidateQueries({ queryKey: ["clip-chat"] });
    } catch (err) {
      setText(m);
      toast.error(errorText(err));
    } finally {
      setPending(null);
    }
  };

  const approve = useAction((id: string) => api.post<Message>(`/api/v1/clips/assistant/messages/${id}/approve`), {
    invalidate: [["clip-chat"], ["clip-jobs"], ["clip-job"], ["posts"]],
    success: (m) => (m.planStatus === "done" ? "Done: the plan was carried out" : "Some steps need your attention"),
    onSuccess: (m) => {
      const first = (m.result ?? []).find((r) => r.ok && r.jobId);
      if (first?.jobId) onOpenJob(first.jobId);
    },
  });
  const dismiss = useAction((id: string) => api.post(`/api/v1/clips/assistant/messages/${id}/dismiss`), { invalidate: [["clip-chat"]] });
  const clear = useAction(() => api.del("/api/v1/clips/assistant"), { invalidate: [["clip-chat"]], success: "Chat cleared" });

  return (
    <Panel className="mb-5 p-0">
      <div className="flex items-center gap-3 border-b border-line-soft px-4 py-3">
        <Avatar size={36} />
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">Clip Producer</h2>
          <p className="text-xs text-muted">Tell me what to clip, edit, render or send to publishing. I prepare a plan from your videos and clips; nothing runs until you approve it.</p>
        </div>
        {messages.length > 0 && open && (
          <Button size="sm" variant="ghost" onClick={() => setConfirmClear(true)}>
            <Trash2 /> Clear chat
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? "Hide" : "Open chat"}
        </Button>
      </div>

      {open && (
        <>
          <div ref={scrollRef} className="max-h-[400px] min-h-32 space-y-3 overflow-y-auto px-4 py-3" aria-live="polite">
            {data.isLoading ? (
              <SkeletonRows rows={3} />
            ) : data.error ? (
              <ErrorState error={data.error} onRetry={() => data.refetch()} />
            ) : messages.length === 0 && !pending ? (
              <div className="py-3 text-[13px] text-muted">
                <p>Try one of these, or write your own command. I can start clip jobs from your media library or a YouTube link, rewrite titles, hooks, captions and hashtags, trim clips, render them and turn them into draft posts.</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {EXAMPLES.map((e) => (
                    <button key={e} type="button" onClick={() => (e.includes("…") ? setText(e.replace("…", "")) : send(e))} className="rounded-full border border-line-soft px-3 py-1 text-xs text-fg hover:border-violet hover:bg-violet/10">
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
                        <PlanCard m={m} onApprove={() => approve.mutate(m.id)} onDismiss={() => dismiss.mutate(m.id)} approving={approve.isPending && approve.variables === m.id} onOpenJob={onOpenJob} />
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
                  <span className="animate-pulse">Looking at your videos and clips and preparing a plan…</span>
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
            <label htmlFor="clip-chat-input" className="sr-only">Command for the Clip Producer</label>
            <Textarea
              id="clip-chat-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send(text);
                }
              }}
              rows={2}
              maxLength={20_000}
              placeholder="e.g. Make 8 clips of 30–60 seconds from my newest video, square with captions"
              className="min-h-12 flex-1 resize-none"
              disabled={!!pending}
            />
            <Button type="submit" variant="primary" loading={!!pending} disabled={!text.trim()}>
              <Send /> Send
            </Button>
          </form>
        </>
      )}
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear the chat?"
        description="The conversation is deleted. Clip jobs and clips stay as they are."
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

function ActionLine({ a }: { a: PlanAction }) {
  const icon = (I: typeof Scissors, cls = "text-violet-soft") => <I className={cn("mt-0.5 size-4 shrink-0", cls)} aria-hidden />;
  switch (a.type) {
    case "clip_video":
      return (
        <>
          {icon(Scissors)}
          <div className="min-w-0 flex-1">
            <p className="font-medium">Clip &ldquo;{a.videoName}&rdquo;</p>
            <p className="text-xs text-muted">
              {a.count} clips of {a.minSeconds}–{a.maxSeconds}s · {a.aspect} · {a.captions ? "captions on" : "no captions"} · {a.transcript === "auto" ? "speech-to-text" : "no transcript"} · renders automatically
            </p>
          </div>
        </>
      );
    case "clip_youtube":
      return (
        <>
          {icon(MonitorPlay)}
          <div className="min-w-0 flex-1">
            <p className="font-medium">Clip a YouTube video</p>
            <p className="truncate text-xs text-muted">{a.url} · {a.count} clips of {a.minSeconds}–{a.maxSeconds}s</p>
          </div>
        </>
      );
    case "edit_clip":
      return (
        <>
          {icon(Pencil)}
          <div className="min-w-0 flex-1">
            <p className="font-medium">Edit &ldquo;{a.clipTitle}&rdquo;</p>
            <p className="text-xs text-muted">{a.summary}</p>
          </div>
        </>
      );
    case "render_clip":
      return (<>{icon(Play)}<p className="min-w-0 flex-1 font-medium">Render &ldquo;{a.clipTitle}&rdquo;</p></>);
    case "clip_to_post":
      return (<>{icon(FileText)}<p className="min-w-0 flex-1 font-medium">Draft post from &ldquo;{a.clipTitle}&rdquo;</p></>);
    case "delete_clip":
      return (<>{icon(Trash2, "text-danger")}<p className="min-w-0 flex-1 font-medium">Delete &ldquo;{a.clipTitle}&rdquo;</p></>);
    case "retry_job":
      return (<>{icon(RotateCw)}<p className="min-w-0 flex-1 font-medium">Retry the job &ldquo;{a.jobName}&rdquo;</p></>);
  }
}

function PlanCard({ m, onApprove, onDismiss, approving, onOpenJob }: { m: Message; onApprove: () => void; onDismiss: () => void; approving: boolean; onOpenJob: (id: string) => void }) {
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
          const r = results[i];
          return (
            <li key={i} className="rounded-md border border-line-soft bg-ink-2/40 p-2.5 text-[13px]">
              <div className="flex items-start gap-2">
                <ActionLine a={a} />
              </div>
              {r && (
                <p className={cn("mt-1.5 flex items-start gap-1 text-xs", r.ok ? "text-success" : "text-danger")}>
                  {r.ok ? <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden /> : <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
                  <span className="flex-1">{r.message}</span>
                  {r.jobId && (
                    <button type="button" onClick={() => onOpenJob(r.jobId!)} className="inline-flex shrink-0 items-center gap-0.5 text-violet-soft underline">
                      Open <ExternalLink className="size-3" aria-hidden />
                    </button>
                  )}
                  {r.postId && (
                    <a href={`/publishing?post=${r.postId}`} className="inline-flex shrink-0 items-center gap-0.5 text-violet-soft underline">
                      Open post <ExternalLink className="size-3" aria-hidden />
                    </a>
                  )}
                </p>
              )}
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
