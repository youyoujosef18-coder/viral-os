"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Check, Copy, ExternalLink, Film, Plus, Send, Sparkles, Terminal, Trash2 } from "lucide-react";
import { api, errorText } from "@/lib/client/api";
import { useAction, useApiQuery } from "@/lib/client/hooks";
import { Badge, Button, ConfirmDialog, ErrorState, Field, PageHeader, Panel, PanelHeader, Select, SkeletonRows, Textarea } from "@/components/ui/primitives";
import { MediaPicker } from "@/components/ui/media-picker";
import { NotConfigured } from "@/components/ui/domain";
import { cn, fmtRelative } from "@/lib/client/utils";

type Engine = "A" | "B";
type Style = { id: string; engine: Engine; name: string; look: string; goodFor: string; noImageApi?: boolean; thumbnail: string };
type ModuleInfo = { repo: string; skill: string; commit: string; syncedAt: string; engines: Record<Engine, { name: string; summary: string; tools: string }>; styles: Style[] };
type Segment = { start: number; end: number; beat: string; visual: string; narration: string; onScreenText: string; sound: string; prompt: string };
type Plan = {
  title: string; hook: string; coreMessage: string; styleNotes: string;
  palette: { color: string; meaning: string }[]; cast: { name: string; description: string }[];
  narration: { language: string; voiceProfile: string; script: string };
  sound: { music: string; sfx: string; ambience: string };
  segments: Segment[]; titleOptions: string[]; caption: string; hashtags: string[]; checks: string[];
};
type Status = "planned" | "rendering" | "ready" | "published";
type Project = { id: string; title: string; style: string; engine: Engine; ratio: string; durationSeconds: number; language: string; brief: string; plan: Plan; status: Status; mediaAssetId: string | null; generatedBy: string | null; moduleCommit: string | null; updatedAt: string; claudeCodeBrief: string };
type ListItem = Pick<Project, "id" | "title" | "style" | "engine" | "ratio" | "durationSeconds" | "status" | "mediaAssetId" | "updatedAt">;

const STATUS: Record<Status, { label: string; tone: "neutral" | "cyan" | "success" | "violet" }> = {
  planned: { label: "Planned", tone: "neutral" },
  rendering: { label: "Rendering", tone: "cyan" },
  ready: { label: "Video ready", tone: "success" },
  published: { label: "Published", tone: "violet" },
};

export default function StickmanNichePage() {
  const params = useSearchParams();
  const router = useRouter();
  const selected = params.get("id");
  const mod = useApiQuery<ModuleInfo>(["stickman-module"], "/api/v1/niches/stickman/module");
  const list = useApiQuery<ListItem[]>(["stickman-projects"], "/api/v1/niches/stickman/projects");
  const open = (id: string | null) => router.replace(id ? `/niches/stickman?id=${id}` : "/niches/stickman");

  return (
    <div>
      <PageHeader
        title="Niche 1 · Stickman videos"
        description="Pick one of the module's 20 styles and give the director a topic, notes or a script. It plans the video by that style's own rules, then you render it and schedule it from here."
        actions={<Button variant="primary" onClick={() => open(null)}><Plus /> New video</Button>}
      />
      {mod.data && <ModuleStrip m={mod.data} />}
      <div className="grid gap-5 lg:grid-cols-[260px_1fr]">
        <Panel as="div" className="h-fit max-h-[75vh] overflow-y-auto p-2">
          {list.isLoading ? <SkeletonRows rows={4} /> : list.data?.length ? (
            <ul>
              {list.data.map((p) => (
                <li key={p.id}>
                  <button onClick={() => open(p.id)} className={cn("w-full rounded-md px-3 py-2 text-left", selected === p.id ? "bg-raised" : "hover:bg-raised/50")}>
                    <span className="line-clamp-2 text-[13.5px]">{p.title}</span>
                    <span className="mt-1 flex items-center gap-1.5 text-xs text-faint">
                      <span className="font-medium text-muted">{p.style}</span>{p.ratio}, {p.durationSeconds}s · {fmtRelative(p.updatedAt)}
                    </span>
                    <Badge tone={STATUS[p.status].tone} className="mt-1.5">{STATUS[p.status].label}</Badge>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="p-3 text-[13px] text-muted">Your stickman videos appear here.</p>}
        </Panel>
        <div className="min-w-0">
          {mod.error ? <ErrorState error={mod.error} onRetry={() => mod.refetch()} /> : !mod.data ? <Panel><SkeletonRows rows={6} /></Panel> : selected ? (
            <ProjectView key={selected} id={selected} m={mod.data} onDeleted={() => open(null)} />
          ) : (
            <Director m={mod.data} onCreated={(id) => open(id)} />
          )}
        </div>
      </div>
    </div>
  );
}

function ModuleStrip({ m }: { m: ModuleInfo }) {
  return (
    <div className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-line-soft bg-ink-2 px-4 py-2.5 text-[13px] text-muted">
      <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-success" aria-hidden /> Connected module</span>
      <a href={m.repo} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-fg hover:underline">doorlessai/stickman-video-director <ExternalLink className="size-3" /></a>
      <span>skill <code className="text-fg">{m.skill}</code></span>
      <span>rules synced from commit <a className="text-fg hover:underline" href={`${m.repo}/tree/${m.commit}`} target="_blank" rel="noreferrer">{m.commit.slice(0, 7)}</a></span>
      <span className="text-faint">MIT licence</span>
    </div>
  );
}

function StyleCard({ s, active, onPick }: { s: Style; active: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={active}
      className={cn("group overflow-hidden rounded-md border text-left transition-colors", active ? "border-violet ring-1 ring-violet" : "border-line-soft hover:border-line")}
    >
      <img src={s.thumbnail} alt={`${s.id} ${s.name} sample frame`} className="aspect-[4/3] w-full bg-ink-2 object-cover" loading="lazy" />
      <div className="p-2">
        <p className="text-[12.5px] font-semibold"><span className="text-violet-soft">{s.id}</span> {s.name}</p>
        <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-faint">{s.goodFor}</p>
      </div>
    </button>
  );
}

function Director({ m, onCreated }: { m: ModuleInfo; onCreated: (id: string) => void }) {
  const [engine, setEngine] = React.useState<Engine>("A");
  const [style, setStyle] = React.useState("A1");
  const [c, setC] = React.useState({ brief: "", ratio: "9:16", durationSeconds: 30, language: "English", narration: "voiceover" });
  const picked = m.styles.find((s) => s.id === style)!;
  const gen = useAction(() => api.post<Project>("/api/v1/niches/stickman/projects", { ...c, style }), { invalidate: [["stickman-projects"]], silentError: true, success: "Video planned", onSuccess: (p) => onCreated(p.id) });
  const pickEngine = (e: Engine) => { setEngine(e); setStyle(`${e}1`); };

  return (
    <Panel>
      <PanelHeader title="Direct a new stickman video" description="Choose the engine and style, then describe the video. The topic is the only thing you have to write." />
      <div className="border-t border-line-soft p-5">
        <div role="radiogroup" aria-label="Engine" className="grid gap-3 md:grid-cols-2">
          {(["A", "B"] as const).map((e) => (
            <button key={e} type="button" role="radio" aria-checked={engine === e} onClick={() => pickEngine(e)} className={cn("rounded-md border p-3 text-left", engine === e ? "border-violet bg-violet/5" : "border-line-soft hover:border-line")}>
              <p className="text-[13.5px] font-semibold">{e} · {m.engines[e].name}</p>
              <p className="mt-1 text-[12.5px] text-muted">{m.engines[e].summary}</p>
              <p className="mt-1.5 text-[12px] text-faint">{m.engines[e].tools}</p>
            </button>
          ))}
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
          {m.styles.filter((s) => s.engine === engine).map((s) => <StyleCard key={s.id} s={s} active={style === s.id} onPick={() => setStyle(s.id)} />)}
        </div>
        <p className="mt-3 text-[13px] text-muted"><span className="font-medium text-fg">{picked.id} · {picked.name}:</span> {picked.look} {picked.noImageApi && <span className="text-success">Needs no image-generation service.</span>}</p>
        <a className="mt-1 inline-flex items-center gap-1 text-[12.5px] text-violet-soft hover:underline" href={`${m.repo}/blob/main/README.md#${engine === "A" ? "a" : "b"}-styles`} target="_blank" rel="noreferrer">See full sample videos for every style <ExternalLink className="size-3" /></a>
      </div>
      <div className="space-y-4 border-t border-line-soft p-5">
        <Field label="Topic, notes or script" htmlFor="sm-brief" hint="A one-line topic works. Paste an article or your own script to keep its words and facts.">
          <Textarea id="sm-brief" rows={5} value={c.brief} onChange={(e) => setC({ ...c, brief: e.target.value })} placeholder="e.g. Why you feel more tired after sleeping in on weekends" />
        </Field>
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Format" htmlFor="sm-ratio"><Select id="sm-ratio" value={c.ratio} onChange={(e) => setC({ ...c, ratio: e.target.value })}><option value="9:16">9:16 vertical (TikTok, Shorts, Reels)</option><option value="16:9">16:9 horizontal (YouTube)</option></Select></Field>
          <Field label="Length" htmlFor="sm-len"><Select id="sm-len" value={c.durationSeconds} onChange={(e) => setC({ ...c, durationSeconds: Number(e.target.value) })}>{[[15, "15 seconds"], [30, "30 seconds"], [45, "45 seconds"], [60, "1 minute"], [90, "90 seconds"], [180, "3 minutes"], [300, "5 minutes"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
          <Field label="Language" htmlFor="sm-lang"><Select id="sm-lang" value={c.language} onChange={(e) => setC({ ...c, language: e.target.value })}>{["English", "French", "Arabic", "Spanish", "German", "Portuguese", "Italian", "Turkish"].map((l) => <option key={l}>{l}</option>)}</Select></Field>
          <Field label="Voice" htmlFor="sm-voice"><Select id="sm-voice" value={c.narration} onChange={(e) => setC({ ...c, narration: e.target.value })}><option value="voiceover">Narrated</option><option value="none">No narration</option></Select></Field>
        </div>
        {gen.error && <NotConfigured error={gen.error} />}
        {gen.error && <p role="alert" className="text-[13px] text-danger">{errorText(gen.error)}</p>}
        <Button variant="primary" size="lg" onClick={() => gen.mutate(undefined)} loading={gen.isPending} disabled={c.brief.trim().length < 3}>
          <Sparkles /> {gen.isPending ? "The director is planning…" : `Plan the video in ${picked.id}`}
        </Button>
      </div>
    </Panel>
  );
}

function CopyBtn({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = React.useState(false);
  return (
    <Button size={label ? "sm" : "icon"} variant="ghost" className={label ? "" : "size-7"} aria-label={label ?? "Copy"} onClick={async () => { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}>
      {done ? <Check className="text-success" /> : <Copy />}{label && (done ? "Copied" : label)}
    </Button>
  );
}

function ProjectView({ id, m, onDeleted }: { id: string; m: ModuleInfo; onDeleted: () => void }) {
  const q = useApiQuery<Project>(["stickman-project", id], `/api/v1/niches/stickman/projects/${id}`);
  const [confirm, setConfirm] = React.useState(false);
  const patch = useAction((body: Partial<Pick<Project, "status" | "mediaAssetId">>) => api.patch<Project>(`/api/v1/niches/stickman/projects/${id}`, body), { invalidate: [["stickman-projects"], ["stickman-project", id]] });
  const del = useAction(() => api.del(`/api/v1/niches/stickman/projects/${id}`), { invalidate: [["stickman-projects"]], success: "Deleted", onSuccess: onDeleted });
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  if (!q.data) return <Panel><SkeletonRows rows={8} /></Panel>;
  const p = q.data;
  const plan = p.plan;
  const style = m.styles.find((s) => s.id === p.style);
  const allPrompts = plan.segments.map((s, i) => `Clip ${i + 1} [${s.start}-${s.end}s]\n${s.prompt}`).join("\n\n");
  const scheduleHref = p.mediaAssetId
    ? `/publishing?new=1&media=${p.mediaAssetId}&title=${encodeURIComponent(plan.title)}&caption=${encodeURIComponent(`${plan.caption}${plan.hashtags.length ? `\n\n${plan.hashtags.map((h) => `#${h}`).join(" ")}` : ""}`)}`
    : null;

  return (
    <div className="space-y-5">
      <Panel>
        <PanelHeader
          title={plan.title}
          description={<span className="flex flex-wrap items-center gap-1.5">{style && <Badge tone="violet">{style.id} · {style.name}</Badge>}<Badge>{p.engine} · {m.engines[p.engine].name}</Badge><Badge>{p.ratio}</Badge><Badge>{p.durationSeconds}s</Badge><Badge>{p.language}</Badge><Badge tone={STATUS[p.status].tone}>{STATUS[p.status].label}</Badge></span>}
          actions={<Button variant="ghost" size="icon" aria-label="Delete video" onClick={() => setConfirm(true)}><Trash2 /></Button>}
        />
        <dl className="grid gap-4 border-t border-line-soft p-5 text-[13.5px] md:grid-cols-2">
          <div><dt className="text-xs text-faint">Hook</dt><dd className="mt-0.5">{plan.hook}</dd></div>
          <div><dt className="text-xs text-faint">Core message</dt><dd className="mt-0.5">{plan.coreMessage}</dd></div>
          <div className="md:col-span-2"><dt className="text-xs text-faint">Style notes</dt><dd className="mt-0.5 whitespace-pre-line text-muted">{plan.styleNotes}</dd></div>
          {plan.palette.length > 0 && <div><dt className="text-xs text-faint">Palette</dt><dd className="mt-1 space-y-1">{plan.palette.map((x, i) => <p key={i}><span className="font-medium">{x.color}</span> <span className="text-muted">· {x.meaning}</span></p>)}</dd></div>}
          {plan.cast.length > 0 && <div><dt className="text-xs text-faint">Cast</dt><dd className="mt-1 space-y-1">{plan.cast.map((x, i) => <p key={i}><span className="font-medium">{x.name}</span> <span className="text-muted">· {x.description}</span></p>)}</dd></div>}
          <div className="md:col-span-2"><dt className="text-xs text-faint">Sound</dt><dd className="mt-0.5 text-muted">Music: {plan.sound.music || "none"} · Effects: {plan.sound.sfx || "none"} · Ambience: {plan.sound.ambience || "none"}</dd></div>
        </dl>
        {plan.narration.script && (
          <div className="border-t border-line-soft p-5">
            <div className="mb-1 flex items-center justify-between"><p className="text-xs text-faint">Narration · {plan.narration.language}{plan.narration.voiceProfile ? ` · ${plan.narration.voiceProfile}` : ""}</p><CopyBtn text={plan.narration.script} label="Copy" /></div>
            <p className="whitespace-pre-line text-[13.5px]">{plan.narration.script}</p>
          </div>
        )}
        {plan.checks.length > 0 && (
          <div className="border-t border-line-soft p-5">
            <p className="mb-1 text-xs text-faint">Still to confirm before production</p>
            <ul className="list-disc space-y-0.5 pl-5 text-[13px] text-muted">{plan.checks.map((x, i) => <li key={i}>{x}</li>)}</ul>
          </div>
        )}
      </Panel>

      <Panel>
        <PanelHeader title={p.engine === "A" ? "Storyboard and clip prompts" : "Shot plan"} description={p.engine === "A" ? "Each prompt stands alone. Paste them into Google Flow (Veo) or another video model in order, then edit the clips together with the narration." : "The direction for each shot. Claude Code animates them with the module's renderer."} actions={p.engine === "A" ? <CopyBtn text={allPrompts} label="Copy all prompts" /> : undefined} />
        <ol className="divide-y divide-line-soft border-t border-line-soft">
          {plan.segments.map((s, i) => (
            <li key={i} className="p-5">
              <div className="mb-2 flex items-center justify-between gap-3">
                <p className="text-[13.5px] font-semibold"><span className="text-violet-soft">{i + 1}</span> · {s.start}–{s.end}s · {s.beat}</p>
                <CopyBtn text={s.prompt} />
              </div>
              <p className="text-[13px] text-muted">{s.visual}</p>
              {s.narration && <p className="mt-1.5 text-[13px]"><span className="text-faint">Narration:</span> {s.narration}</p>}
              {s.onScreenText && <p className="mt-1 text-[13px]"><span className="text-faint">On screen:</span> {s.onScreenText}</p>}
              {s.sound && <p className="mt-1 text-[13px]"><span className="text-faint">Sound:</span> {s.sound}</p>}
              <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-line-soft bg-ink-2 p-3 text-[12.5px] leading-relaxed">{s.prompt}</pre>
            </li>
          ))}
        </ol>
      </Panel>

      <Panel>
        <PanelHeader title="Make the video on your computer" description="The module renders on a computer with Claude Code. Install it once, then hand Claude Code this brief." actions={<CopyBtn text={p.claudeCodeBrief} label="Copy brief for Claude Code" />} />
        <div className="space-y-3 border-t border-line-soft p-5 text-[13.5px]">
          <ol className="list-decimal space-y-2 pl-5 text-muted">
            <li>One-time install, in a terminal with Node.js and Git: <pre className="mt-1 overflow-auto rounded-md border border-line-soft bg-ink-2 p-2.5 text-[12.5px] text-fg">{`git clone --depth 1 ${m.repo}.git\nnpx skills add ./stickman-video-director --skill directing-stickman-videos`}</pre></li>
            <li>Open a terminal in your project folder, run <code className="text-fg">claude</code> and paste the brief. {p.engine === "B" ? "It checks FFmpeg and your voice and image tools, makes a 20-second sample and waits for your OK before the full film." : "It checks your Google Flow login and credits and asks before it spends any."}</li>
            <li>Upload the finished MP4 to the Media Library and attach it below.</li>
          </ol>
          <details className="rounded-md border border-line-soft">
            <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-[13px]"><Terminal className="size-4" /> Preview the brief</summary>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap border-t border-line-soft p-3 text-[12.5px] leading-relaxed">{p.claudeCodeBrief}</pre>
          </details>
          {p.status === "planned" && <Button size="sm" onClick={() => patch.mutate({ status: "rendering" })} loading={patch.isPending}><Film /> Mark as rendering</Button>}
        </div>
      </Panel>

      <Panel>
        <PanelHeader title="Finished video" description="Attach the MP4 from your Media Library, then schedule it with the title, caption and hashtags the director wrote." />
        <div className="space-y-4 border-t border-line-soft p-5">
          <MediaPicker kind="video" value={p.mediaAssetId} onChange={(mediaAssetId) => patch.mutate({ mediaAssetId })} label="Attach the finished video" />
          {plan.caption && <div><div className="mb-1 flex items-center justify-between"><p className="text-xs text-faint">Caption</p><CopyBtn text={plan.caption} /></div><p className="whitespace-pre-line text-[13.5px]">{plan.caption}</p></div>}
          {plan.hashtags.length > 0 && <p className="text-[13.5px] text-cyan">{plan.hashtags.map((h) => `#${h}`).join(" ")}</p>}
          {plan.titleOptions.length > 0 && <div><p className="mb-1 text-xs text-faint">Title options</p><ul className="space-y-1">{plan.titleOptions.map((t, i) => <li key={i} className="flex items-center justify-between gap-2 text-[13.5px]"><span>{t}</span><CopyBtn text={t} /></li>)}</ul></div>}
          <div className="flex flex-wrap gap-2">
            {scheduleHref ? <Link href={scheduleHref}><Button variant="primary"><Send /> Schedule this video</Button></Link> : <Button variant="primary" disabled title="Attach the finished video first"><Send /> Schedule this video</Button>}
            {p.status !== "published" && p.mediaAssetId && <Button onClick={() => patch.mutate({ status: "published" })} loading={patch.isPending}>Mark as published</Button>}
          </div>
        </div>
      </Panel>
      <p className="text-xs text-faint">Planned by {p.generatedBy ?? "AI"} with the module&apos;s {p.style} rules{p.moduleCommit ? ` (commit ${p.moduleCommit.slice(0, 7)})` : ""}.</p>
      <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Delete this video plan?" description="The plan is removed. A video you attached stays in your Media Library." confirmLabel="Delete" loading={del.isPending} onConfirm={() => del.mutate(undefined)} />
    </div>
  );
}

