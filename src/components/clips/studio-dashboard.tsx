"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Activity, AlertTriangle, CheckCircle2, Film, HardDrive, Loader2, Scissors, Video } from "lucide-react";
import { api } from "@/lib/client/api";
import { useApiQuery } from "@/lib/client/hooks";
import { Panel } from "@/components/ui/primitives";
import { cn, fmtRelative } from "@/lib/client/utils";

type Stats = { videosProcessed: number; clipsGenerated: number; clipsRendered: number; jobsProcessing: number; jobsCompleted: number; jobsFailed: number; storageBytes: number; clipStorageBytes: number; recent: { id: string; summary: string; createdAt: string; entityId: string | null; action: string }[] };
export type ProcessingState = { running: boolean; pending: number; error: string | null; lastStep: string | null };

const fmtBytes = (b: number) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${Math.round(b / 1048576)} MB` : `${Math.max(0, Math.round(b / 1024))} KB`);

/**
 * Runs clip processing from the browser while Clip Studio is open: each call to /api/v1/clips/process does
 * as much analysis and rendering as fits in one server function, and the loop continues while work is
 * waiting. With the page closed, the daily cron (or the worker, if deployed) carries on.
 */
export function useClipProcessing(activeJobs: number): ProcessingState {
  const qc = useQueryClient();
  const [state, setState] = React.useState<ProcessingState>({ running: false, pending: 0, error: null, lastStep: null });
  const [kick, setKick] = React.useState(0);
  const busy = React.useRef(false);
  const hasActive = activeJobs > 0;

  React.useEffect(() => {
    const onWork = () => setKick((k) => k + 1);
    window.addEventListener("clips:work", onWork);
    return () => window.removeEventListener("clips:work", onWork);
  }, []);

  React.useEffect(() => {
    if (busy.current) return;
    busy.current = true;
    let alive = true;
    (async () => {
      let failures = 0;
      while (alive) {
        setState((s) => ({ ...s, running: true }));
        try {
          const r = await api.post<{ jobs: number; renders: number; pending: number }>("/api/v1/clips/process");
          failures = 0;
          const step = r.jobs || r.renders ? `${r.jobs ? `analyzed ${r.jobs} video${r.jobs > 1 ? "s" : ""}` : ""}${r.jobs && r.renders ? ", " : ""}${r.renders ? `rendered ${r.renders} clip${r.renders > 1 ? "s" : ""}` : ""}` : null;
          setState({ running: r.pending > 0, pending: r.pending, error: null, lastStep: step });
          if (r.jobs || r.renders) {
            qc.invalidateQueries({ queryKey: ["clip-jobs"] });
            qc.invalidateQueries({ queryKey: ["clip-job"] });
            qc.invalidateQueries({ queryKey: ["clip-stats"] });
          }
          if (!r.pending) break;
          await new Promise((res) => setTimeout(res, 1500));
        } catch (err) {
          failures++;
          setState((s) => ({ ...s, running: false, error: (err as Error).message }));
          if (failures >= 3) break;
          await new Promise((res) => setTimeout(res, 10_000 * failures));
        }
      }
      busy.current = false;
      setState((s) => ({ ...s, running: false }));
    })();
    return () => {
      alive = false;
      busy.current = false;
    };
  }, [kick, hasActive, qc]);

  return state;
}

function Stat({ icon: Icon, label, value, tone }: { icon: typeof Film; label: string; value: string | number; tone?: "danger" | "accent" }) {
  return (
    <div className="flex items-center gap-3 rounded-md border border-line-soft bg-ink-2/30 px-3 py-2.5">
      <Icon className={cn("size-4 shrink-0", tone === "danger" ? "text-danger" : tone === "accent" ? "text-violet-soft" : "text-faint")} aria-hidden />
      <div className="min-w-0">
        <p className="text-[17px] font-semibold tabular-nums leading-tight">{value}</p>
        <p className="truncate text-[11.5px] text-muted">{label}</p>
      </div>
    </div>
  );
}

/** Clip Studio's overview: what has been processed, what's running, storage, and recent activity. */
export function StudioDashboard({ processing }: { processing: ProcessingState }) {
  const stats = useApiQuery<Stats>(["clip-stats"], "/api/v1/clips/stats", { refetchInterval: processing.running ? 5000 : 30_000 });
  const s = stats.data;
  if (!s) return null;
  return (
    <Panel className="mb-5 p-4">
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6">
        <Stat icon={Video} label="Videos processed" value={s.videosProcessed} />
        <Stat icon={Scissors} label={`Clips generated (${s.clipsRendered} rendered)`} value={s.clipsGenerated} />
        <Stat icon={Loader2} label="Jobs processing" value={s.jobsProcessing} tone={s.jobsProcessing ? "accent" : undefined} />
        <Stat icon={CheckCircle2} label="Completed jobs" value={s.jobsCompleted} />
        <Stat icon={AlertTriangle} label="Failed jobs" value={s.jobsFailed} tone={s.jobsFailed ? "danger" : undefined} />
        <Stat icon={HardDrive} label={`Storage (${fmtBytes(s.clipStorageBytes)} in clips)`} value={fmtBytes(s.storageBytes)} />
      </div>
      <div className="mt-3 flex flex-col gap-2 text-xs text-muted lg:flex-row lg:items-start lg:justify-between">
        <p className="flex items-center gap-1.5" aria-live="polite">
          <Activity className={cn("size-3.5", processing.running && "animate-pulse text-violet-soft")} aria-hidden />
          {processing.error
            ? <span className="text-danger">Processing paused: {processing.error}</span>
            : processing.running
              ? `Processing here while this page is open${processing.pending ? ` · ${processing.pending} step${processing.pending > 1 ? "s" : ""} waiting` : ""}${processing.lastStep ? ` · last: ${processing.lastStep}` : ""}`
              : "Nothing waiting. New jobs start as soon as you create them."}
        </p>
        {s.recent.length > 0 && (
          <ul className="space-y-0.5 lg:max-w-[50%] lg:text-right">
            {s.recent.slice(0, 3).map((r) => <li key={r.id} className="truncate">{r.summary} · {fmtRelative(r.createdAt)}</li>)}
          </ul>
        )}
      </div>
    </Panel>
  );
}
