"use client";

import * as React from "react";
import { ArrowUpRight, Check, Crown, Mic, Sparkles, Undo2, X } from "lucide-react";
import { api } from "@/lib/client/api";
import { useAction, useApiQuery, useMe } from "@/lib/client/hooks";
import { OPEN_CEO_CHAT } from "@/components/ceo/ceo-chat";
import { Badge, Button, EmptyState, ErrorState, PageHeader, Panel, PanelHeader, SkeletonRows, Switch, Textarea } from "@/components/ui/primitives";
import { cn, fmtDate, fmtRelative } from "@/lib/client/utils";

type Member = { id: string; name: string; role: string; enabled: boolean; schedule: string; minScore: number; level: number; title: string; xp: number; levelStartXp: number; nextLevelXp: number; progress: number };
type Upgrade = { instructions?: string | null; task?: string | null; criteria?: string | null; minScore?: number | null };
type Item = {
  agentId: string; agentName: string; grade: "A" | "B" | "C" | "D"; review: string; strengths: string; improve: string;
  runs: number; approved: number; avgScore: number | null; xpAwarded: number; xpBefore: number; levelBefore: number; levelAfter: number;
  upgrade: Upgrade | null; why: string | null; previous: { instructions: string; task: string | null; criteria: string | null; minScore: number } | null;
  upgradeStatus: "none" | "proposed" | "applied" | "dismissed";
};
type Review = { id: string; summary: string; priorities: string; items: Item[]; status: string; trigger: string; provider: string | null; periodStart: string | null; periodEnd: string; createdAt: string };
type Office = { state: { enabled: boolean; autoApply: boolean; directives: string; priorities: string; lastReviewAt: string | null; reviewing: boolean }; members: Member[]; reviews: Review[] };

const GRADE_TONE: Record<Item["grade"], string> = { A: "bg-success/15 text-success", B: "bg-cyan/15 text-cyan", C: "bg-warning/15 text-warning", D: "bg-danger/15 text-danger" };

/** The CEO's face: the head of its AI Team office sprite. */
function CeoAvatar({ size = 44 }: { size?: number }) {
  const k = size / 16;
  return <span aria-hidden className="inline-block shrink-0 overflow-hidden rounded-lg border border-amber-400/40 bg-[#2a2540]" style={{ width: size, height: size, backgroundImage: "url(/office/characters/ceo.png)", backgroundSize: `${128 * k}px ${96 * k}px`, backgroundPosition: `0 ${-2 * k}px`, imageRendering: "pixelated" }} />;
}

function providerLabel(p: string | null) {
  if (!p) return "unknown model";
  if (p.startsWith("your-computer/") || p.startsWith("computer/")) return `Claude on your computer (${p.split("/").slice(1).join("/")})`;
  if (p.startsWith("anthropic/")) return `Claude (${p.split("/").slice(1).join("/")})`;
  return `${p} (Claude wasn't available)`;
}

export default function CeoPage() {
  const office = useApiQuery<Office>(["ceo"], "/api/v1/ceo", { refetchInterval: 15_000 });
  const [directives, setDirectives] = React.useState<string | null>(null);
  const runReview = useAction(() => api.post<Review>("/api/v1/ceo/review"), { invalidate: [["ceo"], ["team"]], success: "The CEO finished today's review" });
  const save = useAction((body: Partial<Office["state"]>) => api.patch("/api/v1/ceo", body), { invalidate: [["ceo"]], success: "Saved" });
  const d = office.data;
  const { data: me } = useMe();
  const isOwner = (me as { role?: string } | undefined)?.role === "owner";

  return (
    <div>
      <PageHeader
        title="CEO office"
        description="Claude runs your AI Team as its CEO. Every day it reviews each member's work, grades them, awards XP so they level up, sets the team's priorities, and proposes better instructions. Upgrades apply when you approve them."
        actions={
          <>
            {isOwner && <Button onClick={() => window.dispatchEvent(new Event(OPEN_CEO_CHAT))}><Mic /> Talk to the CEO</Button>}
            <Button variant="primary" onClick={() => runReview.mutate(undefined)} loading={runReview.isPending || d?.state.reviewing} disabled={!d?.state.enabled}><Sparkles /> Review the team now</Button>
          </>
        }
      />
      {office.isLoading ? <Panel><SkeletonRows rows={6} /></Panel> : office.error || !d ? <Panel><ErrorState error={office.error} onRetry={() => office.refetch()} /></Panel> : (
        <div className="space-y-5">
          <Panel className="p-5">
            <div className="flex flex-col gap-5 lg:flex-row">
              <div className="flex min-w-0 flex-1 gap-4">
                <CeoAvatar size={56} />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-[15px] font-semibold"><Crown className="size-4 text-amber-400" aria-hidden /> Claude, CEO</p>
                  <p className="mt-0.5 text-[13px] text-muted">
                    {d.state.lastReviewAt ? `Last review ${fmtRelative(d.state.lastReviewAt)}. Next one about a day later, automatically.` : "No review yet. Run the first one to set everyone's baseline."}
                    {" "}Runs on Claude through your connected computer when you start it here; the daily review uses the best model available on the server.
                  </p>
                  {d.state.priorities && <p className="mt-2 rounded-md border border-amber-400/25 bg-amber-400/5 px-3 py-2 text-[13px]"><span className="font-medium">Team priorities: </span>{d.state.priorities}</p>}
                </div>
              </div>
              <div className="flex shrink-0 flex-col gap-2.5 text-[13px] lg:w-64">
                <label className="flex items-center justify-between gap-3">Daily reviews <Switch checked={d.state.enabled} onCheckedChange={(v) => save.mutate({ enabled: v })} label="Daily CEO reviews" /></label>
                <label className="flex items-center justify-between gap-3">Apply upgrades without asking <Switch checked={d.state.autoApply} onCheckedChange={(v) => save.mutate({ autoApply: v })} label="Apply CEO upgrades automatically" /></label>
              </div>
            </div>
            <div className="mt-5 border-t border-line-soft pt-4">
              <label htmlFor="ceo-directives" className="text-[13px] font-medium">Your directives for the whole team</label>
              <p className="mb-2 text-xs text-muted">Every member reads these on every run, and the CEO grades them against them. For example: “Grow TikTok first; post in French and Arabic; GTE leads matter more than views.”</p>
              <Textarea id="ceo-directives" rows={3} maxLength={4000} value={directives ?? d.state.directives} onChange={(e) => setDirectives(e.target.value)} />
              <div className="mt-2 flex justify-end">
                <Button size="sm" onClick={() => save.mutate({ directives: directives ?? d.state.directives }, { onSuccess: () => setDirectives(null) })} loading={save.isPending} disabled={directives === null || directives === d.state.directives}>Save directives</Button>
              </div>
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Team levels" description="XP comes from approved work (score × 10), reviewed attempts (10) and the CEO's daily grade (A +50, B +30, C +10). Level n needs 100·(n−1)² XP." />
            {d.members.length === 0 ? <EmptyState icon={Crown} title="No team yet" description="Hire your AI Team first; the CEO manages its members." action={<a href="/team" className="text-violet-soft underline">Go to AI Team</a>} /> : (
              <ul className="grid gap-3 border-t border-line-soft p-4 sm:grid-cols-2 xl:grid-cols-3">
                {d.members.map((m) => (
                  <li key={m.id} className={cn("rounded-lg border border-line-soft p-3", !m.enabled && "opacity-60")}>
                    <div className="flex items-baseline justify-between gap-2">
                      <p className="truncate text-[13.5px] font-medium">{m.name}</p>
                      <span className="shrink-0 text-xs font-semibold text-amber-400">Lv {m.level} · {m.title}</span>
                    </div>
                    <div className="mt-2 h-1.5 overflow-hidden rounded bg-line" role="progressbar" aria-valuenow={m.progress} aria-valuemin={0} aria-valuemax={100} aria-label={`${m.name} progress to level ${m.level + 1}`}>
                      <div className="h-full bg-gradient-to-r from-amber-500 to-amber-300" style={{ width: `${m.progress}%` }} />
                    </div>
                    <p className="mt-1 text-[11.5px] tabular-nums text-faint">{m.xp} XP · {m.nextLevelXp - m.xp} to level {m.level + 1}{m.enabled ? "" : " · paused"}</p>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <section aria-label="CEO reviews" className="space-y-4">
            {d.reviews.length === 0 ? <Panel><EmptyState icon={Sparkles} title="No reviews yet" description="Press “Review the team now”. The CEO reads every member's recent work and grades it." /></Panel> : d.reviews.map((r, i) => <ReviewCard key={r.id} r={r} defaultOpen={i === 0} />)}
          </section>
        </div>
      )}
    </div>
  );
}

function ReviewCard({ r, defaultOpen }: { r: Review; defaultOpen: boolean }) {
  const [open, setOpen] = React.useState(defaultOpen);
  const inv = [["ceo"], ["team"]];
  const apply = useAction((agentId?: string) => api.post(`/api/v1/ceo/reviews/${r.id}/apply`, agentId ? { agentId } : {}), { invalidate: inv, success: "Upgrade applied" });
  const dismiss = useAction((agentId?: string) => api.post(`/api/v1/ceo/reviews/${r.id}/dismiss`, agentId ? { agentId } : {}), { invalidate: inv });
  const undo = useAction((agentId: string) => api.post(`/api/v1/ceo/reviews/${r.id}/undo`, { agentId }), { invalidate: inv, success: "Upgrade undone" });
  const pending = r.items.filter((i) => i.upgradeStatus === "proposed").length;
  const ups = r.items.filter((i) => i.levelAfter > i.levelBefore);
  return (
    <Panel>
      <PanelHeader
        title={<span className="flex items-center gap-2"><CeoAvatar size={28} />{r.trigger === "daily" ? "Daily review" : "Review"} · {fmtDate(r.createdAt, true)}</span>}
        description={`${providerLabel(r.provider)}${r.periodStart ? ` · work since ${fmtDate(r.periodStart, true)}` : ""}`}
        actions={<>
          {pending > 0 && <><Button size="sm" variant="primary" onClick={() => apply.mutate(undefined)} loading={apply.isPending && apply.variables === undefined}><Check /> Apply {pending} upgrade{pending > 1 ? "s" : ""}</Button><Button size="sm" variant="ghost" onClick={() => dismiss.mutate(undefined)}><X /> Dismiss</Button></>}
          <Button size="sm" variant="ghost" onClick={() => setOpen((v) => !v)} aria-expanded={open}>{open ? "Hide" : "Show"}</Button>
        </>}
      />
      <div className="border-t border-line-soft px-5 py-4">
        <p className="whitespace-pre-wrap text-[13.5px] leading-relaxed">{r.summary}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {(["A", "B", "C", "D"] as const).map((g) => { const n = r.items.filter((i) => i.grade === g).length; return n ? <span key={g} className={cn("rounded px-2 py-0.5 text-xs font-semibold", GRADE_TONE[g])}>{n} × {g}</span> : null; })}
          {ups.map((i) => <Badge key={i.agentId} tone="warning"><ArrowUpRight className="size-3" /> {i.agentName} → Lv {i.levelAfter}</Badge>)}
        </div>
      </div>
      {open && (
        <ul className="divide-y divide-line-soft border-t border-line-soft">
          {r.items.map((it) => (
            <li key={it.agentId} className="px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn("grid size-7 place-items-center rounded text-[13px] font-bold", GRADE_TONE[it.grade])}>{it.grade}</span>
                <p className="text-[14px] font-medium">{it.agentName}</p>
                <span className="text-xs text-muted">{it.runs} run{it.runs === 1 ? "" : "s"} · {it.approved} approved{it.avgScore !== null ? ` · avg ${it.avgScore}/10` : ""}</span>
                <span className="ml-auto text-xs font-medium text-amber-400">+{it.xpAwarded} XP{it.levelAfter > it.levelBefore ? ` · level ${it.levelBefore} → ${it.levelAfter}` : ""}</span>
              </div>
              <p className="mt-2 whitespace-pre-wrap text-[13px] leading-relaxed">{it.review}</p>
              {(it.strengths || it.improve) && (
                <div className="mt-2 grid gap-2 text-[12.5px] sm:grid-cols-2">
                  {it.strengths && <p><span className="font-medium text-success">Strengths: </span>{it.strengths}</p>}
                  {it.improve && <p><span className="font-medium text-warning">Improve next: </span>{it.improve}</p>}
                </div>
              )}
              {it.upgrade && it.upgradeStatus !== "none" && (
                <div className={cn("mt-3 rounded-md border p-3", it.upgradeStatus === "proposed" ? "border-violet/40 bg-violet/5" : "border-line-soft")}>
                  <p className="text-xs font-medium text-muted">{it.upgradeStatus === "proposed" ? "Proposed upgrade" : it.upgradeStatus === "applied" ? "Upgrade applied" : "Upgrade dismissed"}{it.why ? ` · ${it.why}` : ""}</p>
                  <dl className="mt-2 space-y-2 text-[12.5px]">
                    {(["instructions", "task", "criteria"] as const).map((k) => it.upgrade?.[k] ? (
                      <div key={k}>
                        <dt className="font-medium capitalize">{k === "criteria" ? "Pass criteria" : k}</dt>
                        <dd className="mt-0.5 whitespace-pre-wrap text-muted">{it.upgrade[k]}</dd>
                      </div>
                    ) : null)}
                    {it.upgrade.minScore ? <div><dt className="inline font-medium">Pass mark: </dt><dd className="inline text-muted">{it.previous?.minScore}/10 → {it.upgrade.minScore}/10</dd></div> : null}
                  </dl>
                  <div className="mt-3 flex gap-2">
                    {it.upgradeStatus === "proposed" && <><Button size="sm" variant="primary" onClick={() => apply.mutate(it.agentId)} loading={apply.isPending && apply.variables === it.agentId}><Check /> Apply</Button><Button size="sm" variant="ghost" onClick={() => dismiss.mutate(it.agentId)}><X /> Dismiss</Button></>}
                    {it.upgradeStatus === "applied" && <Button size="sm" variant="ghost" onClick={() => undo.mutate(it.agentId)} loading={undo.isPending && undo.variables === it.agentId}><Undo2 /> Undo</Button>}
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
