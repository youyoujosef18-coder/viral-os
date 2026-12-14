"use client";

import * as React from "react";
import { Cpu, Download, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  ON_DEVICE_MODELS,
  checkSupport,
  effectiveModel,
  type GpuInfo,
  getSettings,
  isModelDownloaded,
  loadModel,
  onDeviceStore,
  removeDownloadedModel,
  saveSettings,
} from "@/lib/client/on-device-ai";
import { Badge, Button, Field, Panel, PanelHeader, Select } from "@/components/ui/primitives";

export function useOnDeviceState() {
  return React.useSyncExternalStore(onDeviceStore.subscribe, onDeviceStore.get, onDeviceStore.server);
}

/** Small card in the corner while the model downloads or writes, so a long first load isn't a silent wait. */
export function OnDeviceAIStatus() {
  const s = useOnDeviceState();
  // Learn which graphics chip this browser uses early, so requests pick a model it can run.
  React.useEffect(() => {
    void checkSupport();
  }, []);
  if (s.phase !== "loading" && s.phase !== "generating") return null;
  const pct = Math.round(s.progress * 100);
  return (
    <div role="status" aria-live="polite" className="fixed bottom-4 right-4 z-40 w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-line bg-ink-2 p-4 shadow-[0_8px_30px_rgba(7,9,18,0.5)]">
      <p className="flex items-center gap-2 text-[13px] font-medium">
        <Cpu className="size-4 text-violet-soft" aria-hidden />
        {s.phase === "loading" ? "Loading on-device AI" : "Writing with on-device AI"}
      </p>
      {s.phase === "loading" ? (
        <>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-raised" aria-hidden>
            <div className="h-full rounded-full bg-violet transition-[width]" style={{ width: `${pct}%` }} />
          </div>
          <p className="mt-2 text-xs text-muted">{pct}% · First time only: the model downloads once and stays in this browser.</p>
        </>
      ) : (
        <p className="mt-1 text-xs text-muted">Running on your computer. Keep this tab open.</p>
      )}
    </div>
  );
}

/** Settings → Integrations: turn on-device AI on or off, pick the model, download or remove it. */
export function OnDeviceAIPanel({ serverAI }: { serverAI: boolean }) {
  const s = useOnDeviceState();
  const [settings, setSettings] = React.useState(getSettings);
  const [support, setSupport] = React.useState<{ ok: boolean; reason?: string; gpu?: GpuInfo } | null>(null);
  const [downloaded, setDownloaded] = React.useState<boolean | null>(null);

  React.useEffect(() => {
    let live = true;
    void checkSupport().then((r) => live && setSupport(r));
    return () => {
      live = false;
    };
  }, []);
  React.useEffect(() => {
    let live = true;
    void isModelDownloaded(settings.model).then((d) => live && setDownloaded(d));
    return () => {
      live = false;
    };
  }, [settings.model, s.phase]);

  const update = (next: Partial<typeof settings>) => {
    saveSettings(next);
    setSettings(getSettings());
  };
  const model = ON_DEVICE_MODELS.find((m) => m.id === settings.model) ?? ON_DEVICE_MODELS[1];
  const gpu = support?.gpu;
  const limited = !!gpu?.integrated && effectiveModel(settings.model) !== settings.model;
  const busy = s.phase === "loading" || s.phase === "generating";

  return (
    <Panel>
      <PanelHeader
        title="On-device AI"
        description={`A free AI model that runs in this browser on your own computer: no API key, no cost per use. ${serverAI ? "It takes over when the paid AI providers can't answer." : "No paid AI provider is working, so AI features use it."}`}
        actions={
          support === null ? null : support.ok ? (
            <Badge tone={settings.enabled ? "success" : "neutral"}>{settings.enabled ? "On" : "Off"}</Badge>
          ) : (
            <Badge tone="warning">Not available here</Badge>
          )
        }
      />
      <div className="grid gap-4 border-t border-line-soft p-5 md:grid-cols-2">
        {support && !support.ok ? (
          <p className="text-[13px] text-muted md:col-span-2">{support.reason} On-device AI needs WebGPU: Chrome or Edge on a Windows, Mac or Linux computer. Phones and Safari usually can&apos;t run it.</p>
        ) : (
          <>
            {gpu && (
              <div className={`rounded-md border p-3 text-xs md:col-span-2 ${gpu.integrated ? "border-warning/30 bg-warning/5" : "border-success/30 bg-success/5"}`}>
                <p className="font-medium text-fg">
                  This browser is using: {gpu.integrated ? "built-in graphics" : "a dedicated graphics card"} ({[gpu.vendor, gpu.architecture, gpu.description].filter(Boolean).join(" ")})
                </p>
                {gpu.integrated ? (
                  <div className="mt-1 space-y-1 text-muted">
                    <p>Built-in chips can only run the Light model{limited ? ", so that one is used instead of the model picked below" : ""}. If this computer has an NVIDIA card (for example an RTX 4060), Chrome isn&apos;t using it yet:</p>
                    <ol className="list-decimal space-y-0.5 pl-5">
                      <li>Windows Settings → System → Display → Graphics.</li>
                      <li>Find Google Chrome (or add it: Browse → chrome.exe), open Options, choose <span className="text-fg">High performance</span> (your NVIDIA card), Save.</li>
                      <li>Quit Chrome completely (also from the tray) and open it again, then come back here.</li>
                    </ol>
                    <p>Faster and more reliable on an NVIDIA card: run Ollama through <a className="text-violet-soft underline" href="/team">AI Team → Connect your computer</a>.</p>
                  </div>
                ) : (
                  <p className="mt-1 text-muted">Dedicated cards with 8 GB (such as an RTX 4060) run every model here, including Best.</p>
                )}
              </div>
            )}
            <Field label="Model" htmlFor="od-model" hint={model.note}>
              <Select id="od-model" value={settings.model} disabled={busy} onChange={(e) => update({ model: e.target.value })}>
                {ON_DEVICE_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>{`${m.label} (${m.size} download)`}</option>
                ))}
              </Select>
            </Field>
            <div className="space-y-2">
              <p className="text-[13px] font-medium">Status</p>
              {!settings.enabled && settings.disabledReason && <p className="rounded-md border border-warning/30 bg-warning/5 p-2 text-xs text-muted">{settings.disabledReason}</p>}
              <p className="text-[13px] text-muted">
                {s.phase === "loading"
                  ? `Downloading… ${Math.round(s.progress * 100)}%`
                  : s.phase === "error"
                    ? `Couldn't start: ${s.detail}`
                    : downloaded
                      ? "Downloaded to this browser. Ready to use."
                      : `Not downloaded yet. It downloads automatically (${model.size}) the first time an AI task needs it, or now.`}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant={downloaded ? "secondary" : "primary"}
                  loading={s.phase === "loading"}
                  disabled={busy || !settings.enabled}
                  onClick={() => loadModel().then(() => toast.success("On-device AI is ready."), (err: Error) => toast.error(`On-device AI couldn't start: ${err.message}`))}
                >
                  <Download /> {downloaded ? "Load now" : "Download now"}
                </Button>
                {downloaded && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => removeDownloadedModel().then(() => { setDownloaded(false); toast.success("Model removed from this browser."); })}>
                    <Trash2 /> Remove download
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => update({ enabled: !settings.enabled })}>
                  {settings.enabled ? "Turn off" : "Turn on"}
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </Panel>
  );
}
