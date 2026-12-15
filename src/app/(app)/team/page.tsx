"use client";

import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2, Copy, Cpu, Laptop, Pencil, Play, Plus, Trash2, UsersRound, AlertTriangle, CircleDashed } from "lucide-react";
import { api, errorText } from "@/lib/client/api";
import { useAction, useApiQuery, useMe } from "@/lib/client/hooks";
import { Badge, Button, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Panel, PanelHeader, Select, SkeletonRows, Switch, TabPanel, Tabs, Textarea } from "@/components/ui/primitives";
import { cn, fmtRelative } from "@/lib/client/utils";
import { PixelOffice, type OfficeActivity } from "@/components/team/pixel-office";

type Member = {
  id: string;
  name: string;
  role: string;
  instructions: string;
  task: string | null;
  criteria: string | null;
  minScore: number;
  schedule: "manual" | "daily" | "weekly";
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  runs: number;
  approvedRuns: number;
  lastScore: number | null;
  lastApproved: boolean | null;
  xp?: number;
  level?: number;
};
type Template = { name: string; role: string; instructions: string; task: string; criteria: string; schedule: Member["schedule"]; minScore: number };
type Result = { id: string; agentId: string; agentName: string; role: string; output: string | null; score: number | null; review: string | null; provider: string | null; createdAt: string };
type Run = { id: string; output: string | null; status: string; error: string | null; score: number | null; review: string | null; approved: boolean; attempts: number; trigger: string; provider: string | null; createdAt: string };
type Runner = { id: string; name: string; engine: string | null; lastSeenAt: string | null; createdAt: string; online: boolean };
type TeamData = { members: Member[]; templates: Template[]; results: Result[]; runners: Runner[]; ai: { server: string[]; broken?: { name: string; model: string; reason: string }[]; onDevice: boolean; computer: boolean } };
type SetActivity = (id: string, a: OfficeActivity | null) => void;

const SCHEDULE_LABEL: Record<Member["schedule"], string> = { manual: "On demand", daily: "Every day", weekly: "Every week" };

function ScoreBadge({ score, approved }: { score: number | null; approved?: boolean | null }) {
  if (score === null) return <Badge tone="neutral" title="The reviewer couldn't score this result">Not reviewed</Badge>;
  return <Badge tone={approved ?? score >= 7 ? "success" : score >= 5 ? "warning" : "danger"}>{score}/10</Badge>;
}

export default function TeamPage() {
  const params = useSearchParams();
  const [tab, setTab] = React.useState(params.get("tab") === "results" ? "results" : "team");
  const tabParam = params.get("tab");
  const [seenTab, setSeenTab] = React.useState(tabParam);
  if (seenTab !== tabParam) {
    setSeenTab(tabParam);
    setTab(tabParam === "results" ? "results" : "team");
  }
  const data = useApiQuery<TeamData>(["team"], "/api/v1/team");
  const [editing, setEditing] = React.useState<Member | null>(null);
  const [openMember, setOpenMember] = React.useState<Member | null>(null);
  const [runAll, setRunAll] = React.useState<{ done: number; total: number; current: string } | null>(null);
  const qc = useQueryClient();
  const members = data.data?.members ?? [];
  const [activity, setActivityMap] = React.useState<Record<string, OfficeActivity>>({});
  const setActivity = React.useCallback<SetActivity>((id, a) => {
    setActivityMap((m) => {
      const next = { ...m };
      if (a) next[id] = a;
      else delete next[id];
      return next;
    });
    // Results stay on the office bubble for a while, then clear.
    if (a && a.state !== "writing")
      setTimeout(() => setActivityMap((m) => {
        if (m[id]?.at !== a.at) return m;
        const next = { ...m };
        delete next[id];
        return next;
      }), 20_000);
  }, []);
  const [computerBusy, setComputerBusy] = React.useState(false);
  React.useEffect(() => {
    const on = (e: Event) => setComputerBusy((e as CustomEvent<{ state: string }>).detail.state === "writing");
    window.addEventListener("viral:computer-ai", on);
    return () => window.removeEventListener("viral:computer-ai", on);
  }, []);
  const onlineComputer = data.data?.runners.find((r) => r.online) ?? null;
  // Refresh now and then so scheduled work done by the connected computer shows up.
  React.useEffect(() => {
    if (!onlineComputer) return;
    const t = setInterval(() => qc.invalidateQueries({ queryKey: ["team"] }), 30_000);
    return () => clearInterval(t);
  }, [onlineComputer, qc]);

  const runWholeTeam = async () => {
    const active = members.filter((m) => m.enabled);
    if (!active.length) return;
    let passed = 0;
    for (let i = 0; i < active.length; i++) {
      setRunAll({ done: i, total: active.length, current: active[i].name });
      setActivity(active[i].id, { state: "writing", at: Date.now() });
      try {
        const run = await api.post<Run>(`/api/v1/team/${active[i].id}/run`);
        if (run.approved) passed++;
        setActivity(active[i].id, { state: "done", score: run.score, approved: run.approved, at: Date.now() });
      } catch (err) {
        setActivity(active[i].id, { state: "failed", at: Date.now() });
        toast.error(`${active[i].name}: ${errorText(err)}`);
      }
      await qc.invalidateQueries({ queryKey: ["team"] });
    }
    setRunAll(null);
    toast.success(`Team finished: ${passed} of ${active.length} results passed review and were saved.`);
  };

  return (
    <div>
      <PageHeader
        title="AI Team"
        description="AI specialists that work on standing tasks with your real accounts and analytics. A reviewer scores every result, weak work is redone once, and only results that pass are saved to Results."
        actions={members.length ? (
          <>
            <Button onClick={() => setTab("hire")}><Plus /> Add members</Button>
            <Button variant="primary" onClick={runWholeTeam} loading={!!runAll} disabled={!!runAll || !members.some((m) => m.enabled)}><Play /> Run whole team</Button>
          </>
        ) : undefined}
      />
      {data.isLoading ? <Panel><SkeletonRows /></Panel> : data.error ? <Panel><ErrorState error={data.error} onRetry={() => data.refetch()} /></Panel> : (
        <>
          <EnginePanel ai={data.data!.ai} runners={data.data!.runners} />
          {members.length > 0 && (
            <div className="mb-4">
              <PixelOffice
                ceo
                members={members}
                activity={activity}
                computer={onlineComputer ? { name: onlineComputer.name, engine: onlineComputer.engine } : null}
                computerBusy={computerBusy}
                onSelect={(id) => {
                  const m = members.find((x) => x.id === id);
                  if (m) setOpenMember(m);
                }}
              />
              <p className="mt-1.5 text-[11px] text-faint">Office art from Pixel Agents (MIT). Click a name to see that member&apos;s runs.</p>
            </div>
          )}
          {runAll && (
            <Panel className="mb-4 p-4" aria-live="polite">
              <p className="text-[13px]">Working: <span className="font-medium">{runAll.current}</span> ({runAll.done + 1} of {runAll.total}). Each member writes, gets reviewed, and redoes weak work once.</p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-raised"><div className="h-full bg-violet transition-[width]" style={{ width: `${(runAll.done / runAll.total) * 100}%` }} /></div>
            </Panel>
          )}
          {!members.length ? (
            <Hire templates={data.data!.templates} existing={[]} onHired={() => setTab("team")} />
          ) : (
            <Tabs value={tab} onValueChange={setTab} items={[{ value: "team", label: `Team (${members.length})` }, { value: "results", label: `Results (${data.data!.results.length})` }, { value: "hire", label: "Add members" }]}>
              <TabPanel value="team">
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {members.map((m) => <MemberCard key={m.id} m={m} disabled={!!runAll} onOpen={() => setOpenMember(m)} onEdit={() => setEditing(m)} setActivity={setActivity} />)}
                </div>
              </TabPanel>
              <TabPanel value="results"><Results results={data.data!.results} /></TabPanel>
              <TabPanel value="hire"><Hire templates={data.data!.templates} existing={members.map((m) => m.name)} onHired={() => setTab("team")} /></TabPanel>
            </Tabs>
          )}
        </>
      )}
      {editing && <MemberEditor member={editing} onClose={() => setEditing(null)} />}
      {openMember && <MemberRuns member={openMember} onClose={() => setOpenMember(null)} />}
    </div>
  );
}

/** Which AI does the work, and what that means for scheduled tasks. */
function EnginePanel({ ai, runners }: { ai: TeamData["ai"]; runners: Runner[] }) {
  const { data: me } = useMe();
  const isOwner = (me as { role?: string } | undefined)?.role === "owner";
  const server = ai.server.length > 0;
  const computer = runners.find((r) => r.online);
  const [connect, setConnect] = React.useState(false);
  const headline = server
    ? `Working with: ${ai.server.join(", ")}`
    : computer
      ? `Working with: your computer (${computer.engine ?? computer.name})`
      : ai.onDevice
        ? "Working with: on-device AI in this browser (free)"
        : "No AI is available yet";
  return (
    <Panel className="mb-4 p-4">
      <div className="flex flex-wrap items-start gap-3">
        <Cpu className="mt-0.5 size-5 shrink-0 text-violet-soft" aria-hidden />
        <div className="min-w-0 flex-1 text-[13px]">
          <p className="font-medium">
            {headline}
            {server && computer && <span className="font-normal text-muted">, then your computer if those fail</span>}
          </p>
          <p className="mt-0.5 text-muted">
            {server
              ? "Scheduled members run in the background, even when VIRAL OS is closed."
              : computer
                ? "Your computer answers every AI request on the site and runs scheduled members while the runner is open on it."
                : ai.onDevice
                  ? "Members run while this page is open. Connect your computer (Claude Code or Ollama) or add a free Gemini or Groq key for more."
                  : "Connect your computer to use your own Claude account (Claude Code) or a local model on your graphics card (Ollama), or add a free Gemini, Groq or OpenRouter key."}
          </p>
          {!!ai.broken?.length && (
            <ul className="mt-2 space-y-0.5 text-xs text-warning">
              {ai.broken.map((b) => <li key={b.name}>{b.name} is not working and is skipped: {b.reason}</li>)}
            </ul>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={computer || server ? "secondary" : "primary"} onClick={() => setConnect(true)}><Laptop /> {runners.length ? "Your computer" : "Connect your computer"}</Button>
          {isOwner && !server && <Link href="/admin?tab=keys&group=AI"><Button size="sm"><Plus /> Add a free AI key</Button></Link>}
        </div>
      </div>
      {runners.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-2 border-t border-line-soft pt-3 text-xs">
          {runners.map((r) => (
            <li key={r.id} className="flex items-center gap-1.5 rounded-md border border-line-soft px-2 py-1">
              <span className={cn("size-2 rounded-full", r.online ? "bg-success" : "bg-faint")} aria-hidden />
              <span className="font-medium">{r.name}</span>
              <span className="text-muted">{r.online ? `online${r.engine ? `, ${r.engine}` : ""}` : r.lastSeenAt ? `offline, last seen ${fmtRelative(r.lastSeenAt)}` : "not started yet"}</span>
            </li>
          ))}
        </ul>
      )}
      {connect && <ComputerDialog runners={runners} onClose={() => setConnect(false)} />}
    </Panel>
  );
}

/** Connect a computer: create its token and show the two commands to run on it. */
function ComputerDialog({ runners, onClose }: { runners: Runner[]; onClose: () => void }) {
  const [name, setName] = React.useState("My PC");
  const [created, setCreated] = React.useState<{ token: string; name: string } | null>(null);
  const create = useAction((n: string) => api.post<{ token: string; runner: Runner }>("/api/v1/runner/tokens", { name: n }), {
    invalidate: [["team"]],
    onSuccess: (r) => setCreated({ token: r.token, name: r.runner.name }),
  });
  const remove = useAction((id: string) => api.del(`/api/v1/runner/tokens/${id}`), { invalidate: [["team"]], success: "Computer disconnected" });
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const download = `curl.exe -L -o viral-os-runner.mjs ${origin}/viral-os-runner.mjs`;
  const start = created ? `node viral-os-runner.mjs --url ${origin} --token ${created.token}` : "";
  const copy = (t: string) => {
    navigator.clipboard.writeText(t);
    toast.success("Copied");
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Your computer as the AI engine" description="A small script on your computer answers the site's AI requests with Claude Code (your own Claude account) or Ollama (a free model on your graphics card)." wide>
      <div className="space-y-4 text-[13px]">
        <ol className="list-decimal space-y-2 pl-5 text-muted">
          <li>
            Install <a className="text-violet-soft underline" href="https://nodejs.org" target="_blank" rel="noreferrer">Node.js</a> 18 or later, and one AI engine:
            <ul className="mt-1 list-disc space-y-1 pl-5">
              <li><span className="text-fg">Claude Code</span> (needs a Claude Pro or Max plan; uses that plan&apos;s limits). In PowerShell: <code className="rounded bg-ink-2 px-1">irm https://claude.ai/install.ps1 | iex</code>, then run <code className="rounded bg-ink-2 px-1">claude</code> once to sign in.</li>
              <li><span className="text-fg">or Ollama</span> (free, runs on your NVIDIA card): install from <a className="text-violet-soft underline" href="https://ollama.com/download" target="_blank" rel="noreferrer">ollama.com</a>, then <code className="rounded bg-ink-2 px-1">ollama pull qwen2.5:7b</code> (fits an 8 GB RTX 4060).</li>
            </ul>
          </li>
          <li>Create a token for this computer below, then run the two commands in PowerShell and leave that window open.</li>
        </ol>
        {!created ? (
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Computer name" htmlFor="rn-name" className="min-w-48 flex-1"><Input id="rn-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
            <Button variant="primary" onClick={() => create.mutate(name)} loading={create.isPending}><Laptop /> Create token</Button>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-warning">This token is shown once. Anyone with it can read the prompts your workspace sends and answer them, so keep it private.</p>
            {[download, start].map((cmd, i) => (
              <div key={i} className="flex items-start gap-2">
                <code className="min-w-0 flex-1 break-all rounded-md bg-ink-2 p-2 text-xs">{cmd}</code>
                <Button size="sm" variant="ghost" onClick={() => copy(cmd)} aria-label={`Copy command ${i + 1}`}><Copy /></Button>
              </div>
            ))}
            <p className="text-xs text-muted">Add <code className="rounded bg-ink-2 px-1">--engine ollama</code> to use Ollama when Claude Code is also installed, and <code className="rounded bg-ink-2 px-1">--model</code> to pick a model. &ldquo;{created.name}&rdquo; shows as online here within a few seconds of starting.</p>
          </div>
        )}
        {runners.length > 0 && (
          <div className="border-t border-line-soft pt-3">
            <p className="mb-2 font-medium">Connected computers</p>
            <ul className="space-y-1.5">
              {runners.map((r) => (
                <li key={r.id} className="flex items-center gap-2 text-xs">
                  <span className={cn("size-2 rounded-full", r.online ? "bg-success" : "bg-faint")} aria-hidden />
                  <span className="font-medium">{r.name}</span>
                  <span className="flex-1 text-muted">{r.online ? `online${r.engine ? `, ${r.engine}` : ""}` : r.lastSeenAt ? `last seen ${fmtRelative(r.lastSeenAt)}` : "never started"}</span>
                  <Button size="sm" variant="ghost" onClick={() => remove.mutate(r.id)} loading={remove.isPending && remove.variables === r.id}><Trash2 /> Disconnect</Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function MemberCard({ m, disabled, onOpen, onEdit, setActivity }: { m: Member; disabled: boolean; onOpen: () => void; onEdit: () => void; setActivity: SetActivity }) {
  const run = useAction(async () => {
    setActivity(m.id, { state: "writing", at: Date.now() });
    try {
      const r = await api.post<Run>(`/api/v1/team/${m.id}/run`);
      setActivity(m.id, { state: "done", score: r.score, approved: r.approved, at: Date.now() });
      return r;
    } catch (err) {
      setActivity(m.id, { state: "failed", at: Date.now() });
      throw err;
    }
  }, {
    invalidate: [["team"], ["team-runs", m.id]],
    success: (r) => (r.approved ? `${m.name} delivered ${r.score}/10. Saved to Results.` : r.score === null ? `${m.name} finished. The review couldn't score it.` : `${m.name} scored ${r.score}/10, below the ${m.minScore} bar. Open their runs to see the feedback.`),
  });
  const toggle = useAction((enabled: boolean) => api.patch(`/api/v1/agents/${m.id}`, { enabled }), { invalidate: [["team"]] });
  return (
    <Panel className={cn("flex flex-col", !m.enabled && "opacity-70")}>
      <div className="flex items-start gap-3 p-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-violet/15 text-[13px] font-semibold text-violet-soft" aria-hidden>{m.name.split(" ").map((w) => w[0]).slice(0, 2).join("")}</span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold">{m.name}</p>
          <p className="text-xs capitalize text-muted">{m.role.replace(/_/g, " ")}</p>
        </div>
        <Switch checked={m.enabled} onCheckedChange={(v) => toggle.mutate(v)} label={`${m.name} on`} />
      </div>
      <p className="line-clamp-3 border-t border-line-soft px-4 py-3 text-[13px] text-muted">{m.task}</p>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-line-soft px-4 py-2.5 text-xs text-muted">
        <Badge tone={m.schedule === "manual" ? "neutral" : "cyan"}>{SCHEDULE_LABEL[m.schedule]}</Badge>
        {m.lastScore !== null || m.lastApproved !== null ? <ScoreBadge score={m.lastScore} approved={m.lastApproved} /> : null}
        <span>{m.approvedRuns}/{m.runs} passed</span>
        {m.lastRunAt && <span className="ml-auto">{fmtRelative(m.lastRunAt)}</span>}
      </div>
      <div className="mt-auto flex gap-1 border-t border-line-soft p-2">
        <Button size="sm" variant="primary" onClick={() => run.mutate(undefined)} loading={run.isPending} disabled={disabled || !m.enabled}><Play /> Run now</Button>
        <Button size="sm" variant="ghost" onClick={onOpen}>Runs</Button>
        <Button size="sm" variant="ghost" onClick={onEdit}><Pencil /> Edit</Button>
        <span className="sr-only" aria-live="polite">{run.isPending ? `${m.name} is working` : ""}</span>
      </div>
      {run.isPending && <p className="border-t border-line-soft px-4 py-2 text-xs text-muted">Writing, then reviewing. This can take a minute.</p>}
    </Panel>
  );
}

function Hire({ templates, existing, onHired }: { templates: Template[]; existing: string[]; onHired: () => void }) {
  const available = templates.filter((t) => !existing.includes(t.name));
  const [picked, setPicked] = React.useState<string[]>(() => available.map((t) => t.name));
  const hire = useAction((names: string[]) => api.post<{ hired: unknown[] }>("/api/v1/team/hire", { names }), {
    invalidate: [["team"]],
    success: (r) => `${r.hired.length} team member${r.hired.length === 1 ? "" : "s"} added`,
    onSuccess: onHired,
  });
  if (!available.length) return <Panel><EmptyState icon={UsersRound} title="Everyone is on the team" description="Every starter role is hired. Edit a member to change their task, or create custom agents in AI Agents." /></Panel>;
  return (
    <Panel>
      <PanelHeader title={existing.length ? "Add members" : "Hire your AI team"} description="Each member has a standing task, pass criteria and a schedule. You can edit all of it afterwards." actions={<Button variant="primary" onClick={() => hire.mutate(picked)} loading={hire.isPending} disabled={!picked.length}><UsersRound /> Hire {picked.length || ""}</Button>} />
      <ul className="grid gap-3 border-t border-line-soft p-4 md:grid-cols-2">
        {available.map((t) => {
          const on = picked.includes(t.name);
          return (
            <li key={t.name}>
              <button type="button" aria-pressed={on} onClick={() => setPicked((p) => (on ? p.filter((n) => n !== t.name) : [...p, t.name]))} className={cn("h-full w-full rounded-md border p-4 text-left transition-colors", on ? "border-violet bg-violet/10" : "border-line-soft bg-ink-2 hover:border-line")}>
                <span className="flex items-center gap-2"><span className="flex-1 text-[13.5px] font-semibold">{t.name}</span><Badge tone={t.schedule === "manual" ? "neutral" : "cyan"}>{SCHEDULE_LABEL[t.schedule]}</Badge>{on && <CheckCircle2 className="size-4 text-violet-soft" aria-hidden />}</span>
                <span className="mt-1.5 line-clamp-3 block text-xs text-muted">{t.task}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function Results({ results }: { results: Result[] }) {
  const [open, setOpen] = React.useState<string | null>(results[0]?.id ?? null);
  if (!results.length) return <Panel><EmptyState icon={CheckCircle2} title="No approved results yet" description="Run a team member. Results that pass the reviewer's bar are saved here automatically." /></Panel>;
  return (
    <Panel>
      <ul className="divide-y divide-line-soft">
        {results.map((r) => (
          <li key={r.id}>
            <button type="button" onClick={() => setOpen(open === r.id ? null : r.id)} aria-expanded={open === r.id} className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-raised/40">
              <ScoreBadge score={r.score} approved />
              <span className="min-w-0 flex-1"><span className="block truncate text-[13.5px] font-medium">{r.agentName}</span><span className="block truncate text-xs text-muted">{r.output?.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "")}</span></span>
              <span className="shrink-0 text-xs text-faint">{fmtRelative(r.createdAt)}</span>
            </button>
            {open === r.id && (
              <div className="px-5 pb-5">
                {r.review && <p className="mb-2 text-xs text-muted">Reviewer: {r.review}</p>}
                <div className="whitespace-pre-wrap rounded-md bg-ink-2 p-4 text-[13px] leading-relaxed">{r.output}</div>
                <div className="mt-2 flex items-center gap-2 text-xs text-faint">
                  <Button size="sm" variant="ghost" onClick={() => { navigator.clipboard.writeText(r.output ?? ""); toast.success("Copied"); }}><Copy /> Copy</Button>
                  {r.provider && <span>Written by {r.provider}</span>}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function MemberRuns({ member, onClose }: { member: Member; onClose: () => void }) {
  const runs = useApiQuery<Run[]>(["team-runs", member.id], `/api/v1/agents/${member.id}/runs`);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`${member.name}: runs`} description={`Passes at ${member.minScore}/10 or higher. ${SCHEDULE_LABEL[member.schedule]}.`} wide>
      {runs.isLoading ? <SkeletonRows /> : runs.error ? <ErrorState error={runs.error} /> : !runs.data?.length ? <p className="text-[13px] text-muted">No runs yet. Use Run now on their card.</p> : (
        <ul className="space-y-4">
          {runs.data.map((r) => (
            <li key={r.id} className="rounded-md border border-line-soft p-4">
              <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted">
                <ScoreBadge score={r.score} approved={r.approved} />
                {r.approved ? <span className="flex items-center gap-1 text-success"><CheckCircle2 className="size-3.5" aria-hidden /> Saved to Results</span> : r.score === null ? <span className="flex items-center gap-1"><CircleDashed className="size-3.5" aria-hidden /> Not reviewed</span> : <span className="flex items-center gap-1 text-warning"><AlertTriangle className="size-3.5" aria-hidden /> Below the bar</span>}
                {r.attempts > 1 && <span>Redone once after review</span>}
                <span>{r.trigger === "schedule" ? "Scheduled" : "Run manually"}, {fmtRelative(r.createdAt)}</span>
                {r.provider && <span className="ml-auto">{r.provider}</span>}
              </div>
              {r.review && <p className="mb-2 text-xs text-muted">Reviewer: {r.review}</p>}
              {r.output && <div className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-ink-2 p-3 text-[13px] leading-relaxed">{r.output}</div>}
              {r.error && <p className="text-[13px] text-danger">{r.error}</p>}
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

function MemberEditor({ member, onClose }: { member: Member; onClose: () => void }) {
  const [f, setF] = React.useState({ name: member.name, role: member.role, instructions: member.instructions, task: member.task ?? "", criteria: member.criteria ?? "", minScore: member.minScore, schedule: member.schedule });
  const save = useAction(() => api.patch(`/api/v1/agents/${member.id}`, f), { invalidate: [["team"]], success: "Team member saved", onSuccess: onClose });
  const remove = useAction(() => api.del(`/api/v1/agents/${member.id}`), { invalidate: [["team"]], success: `${member.name} removed from the team`, onSuccess: onClose });
  const [confirmRemove, setConfirmRemove] = React.useState(false);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`Edit ${member.name}`} wide footer={<>
      {confirmRemove ? <Button variant="danger" className="mr-auto" onClick={() => remove.mutate(undefined)} loading={remove.isPending}>Remove {member.name} and their runs</Button> : <Button variant="ghost" className="mr-auto" onClick={() => setConfirmRemove(true)}>Remove from team</Button>}
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" onClick={() => save.mutate(undefined)} loading={save.isPending} disabled={!f.name.trim() || f.task.trim().length < 10 || f.instructions.trim().length < 20}>Save</Button>
    </>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" htmlFor="tm-n"><Input id="tm-n" value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Role" htmlFor="tm-r"><Input id="tm-r" value={f.role} maxLength={60} onChange={(e) => setF({ ...f, role: e.target.value })} /></Field>
        <Field label="Standing task" htmlFor="tm-t" className="sm:col-span-2" hint="What they do every time they run. They always get your accounts, recent analytics, ideas and scripts as context."><Textarea id="tm-t" rows={4} value={f.task} onChange={(e) => setF({ ...f, task: e.target.value })} /></Field>
        <Field label="Pass criteria" htmlFor="tm-c" className="sm:col-span-2" hint="The reviewer scores each result against this. Be specific."><Textarea id="tm-c" rows={3} value={f.criteria} onChange={(e) => setF({ ...f, criteria: e.target.value })} /></Field>
        <Field label="Personality and expertise" htmlFor="tm-i" className="sm:col-span-2"><Textarea id="tm-i" rows={3} value={f.instructions} onChange={(e) => setF({ ...f, instructions: e.target.value })} /></Field>
        <Field label="Schedule" htmlFor="tm-s" hint="Scheduled runs need a server AI key (free Gemini, Groq or OpenRouter work) or your connected computer running."><Select id="tm-s" value={f.schedule} onChange={(e) => setF({ ...f, schedule: e.target.value as Member["schedule"] })}>{(Object.keys(SCHEDULE_LABEL) as Member["schedule"][]).map((s) => <option key={s} value={s}>{SCHEDULE_LABEL[s]}</option>)}</Select></Field>
        <Field label={`Pass mark (${f.minScore}/10)`} htmlFor="tm-m" hint="Results scoring at least this are saved to Results."><input id="tm-m" type="range" min={1} max={10} step={1} value={f.minScore} onChange={(e) => setF({ ...f, minScore: Number(e.target.value) })} className="w-full accent-violet" /></Field>
      </div>
    </Dialog>
  );
}
