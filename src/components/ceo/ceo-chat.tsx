"use client";

import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, CircleAlert, Clapperboard, Crown, Maximize2, Mic, MicOff, Pause, Play, ScrollText, Send, Sparkles, Square, Trash2, Volume2, VolumeX, Wand2, X } from "lucide-react";
import { api, errorText } from "@/lib/client/api";
import { useAction, useApiQuery, useMe } from "@/lib/client/hooks";
import { Button, ConfirmDialog, ErrorState, Select, SkeletonRows, Switch, Textarea } from "@/components/ui/primitives";
import { cn, fmtRelative } from "@/lib/client/utils";
import { fetchUltronAudio, playUltron, unlockUltronAudio, type UltronPlayback } from "./ultron-voice";
import { voiceBus } from "./voice-bus";
import { CeoCinematicFullscreen, CeoCinematicStage } from "./ceo-cinematic";

type PlanAction =
  | { type: "run_review" }
  | { type: "set_directives"; directives: string }
  | { type: "run_member" | "pause_member" | "resume_member"; agentId: string; agentName: string }
  | { type: "apply_upgrades" | "dismiss_upgrades"; reviewId: string; agentId: string | null; agentName: string | null; count: number };
type ActionResult = { ok: boolean; message: string };
type Message = { id: string; role: "user" | "assistant"; content: string; via: "text" | "voice"; plan: PlanAction[] | null; planStatus: "proposed" | "done" | "dismissed" | "partial" | null; result: ActionResult[] | null; provider: string | null; createdAt: string };
type ChatData = { ceo: { enabled: boolean; members: number; teamLevel: number; priorities: string }; serverTranscription: boolean; ultronVoice: boolean; messages: Message[] };

/** Any page can open the chat: window.dispatchEvent(new Event(OPEN_CEO_CHAT)). */
export const OPEN_CEO_CHAT = "vos:open-ceo-chat";

const LANGS = [
  { value: "auto", label: "Auto" },
  { value: "fr-FR", label: "Français" },
  { value: "en-US", label: "English" },
  { value: "ar-DZ", label: "العربية" },
] as const;

/** How the CEO sounds: OpenUltron's voice with its metallic layer (default, heavy) or without it. */
const VOICE_STYLES = [
  { value: "ultron", label: "Ultron", amount: 1 },
  { value: "heavy", label: "Ultron heavy", amount: 2 },
  { value: "clean", label: "Clean", amount: 0 },
] as const;

const EXAMPLES = ["Who's performing best this week?", "Review the team now", "What should the team focus on?", "Apply the upgrades you proposed"];

// ------------------------------------------------------------------ browser speech

type Recognition = {
  lang: string; interimResults: boolean; continuous: boolean; maxAlternatives: number;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
};
function recognitionCtor(): (new () => Recognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}
const canRecord = () => typeof window !== "undefined" && typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
const canSpeak = () => typeof window !== "undefined" && "speechSynthesis" in window;

/** When the microphone is blocked, say exactly how to unblock it in Chrome or Edge. */
async function micBlockedHelp() {
  let denied = true;
  try {
    const st = await navigator.permissions?.query({ name: "microphone" as PermissionName });
    denied = !st || st.state === "denied";
  } catch {
    /* Safari/Firefox don't expose it */
  }
  toast.error(
    denied
      ? "The microphone is blocked for this site. Click the icon left of the address bar (tune or padlock), set Microphone to Allow, then reload the page."
      : "Allow the microphone when your browser asks, to talk to the CEO.",
    { duration: 12000 },
  );
}

function readPref<T extends string>(key: string, fallback: T): T {
  try {
    return (localStorage.getItem(key) as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}
function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

/** The language to listen and speak in: the picked one, or the browser's. */
function resolveLang(pick: string) {
  if (pick !== "auto") return pick;
  const n = (typeof navigator !== "undefined" && navigator.language) || "en-US";
  return n.startsWith("fr") ? "fr-FR" : n.startsWith("ar") ? "ar-DZ" : n.includes("-") ? n : "en-US";
}

/** Text for the voice: no markdown, links or ids. Arabic script is read with an Arabic voice. */
function speakable(text: string) {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/https?:\/\/\S+/g, "").replace(/[*_#`>|]/g, "").replace(/\n+/g, ". ").replace(/\s{2,}/g, " ").trim();
}
function voiceLangFor(text: string, fallback: string) {
  if (/[؀-ۿ]/.test(text)) return "ar";
  return fallback.slice(0, 2);
}
/** The browser's own voice when the Ultron voice isn't set up: a deep male neural voice when there is one. */
function pickVoice(lang: string) {
  const voices = window.speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith(lang));
  return (
    voices.find((v) => /christopher|henri|ismael|hamed/i.test(v.name)) ??
    voices.find((v) => /(natural|neural|online)/i.test(v.name) && /(guy|andrew|brian|davis|eric|roger|steffan|remy|denise)/i.test(v.name)) ??
    voices.find((v) => /natural|neural|online|google/i.test(v.name)) ??
    voices[0] ??
    null
  );
}

// ------------------------------------------------------------------ the face

function CeoAvatar({ size = 36, talking = false }: { size?: number; talking?: boolean }) {
  const k = size / 16;
  return (
    <span
      aria-hidden
      className={cn("inline-block shrink-0 overflow-hidden rounded-lg border border-amber-400/50 bg-[#2a2540]", talking && "ring-2 ring-amber-400/70 motion-safe:animate-pulse")}
      style={{ width: size, height: size, backgroundImage: "url(/office/characters/ceo.png)", backgroundSize: `${128 * k}px ${96 * k}px`, backgroundPosition: `0 ${-2 * k}px`, imageRendering: "pixelated" }}
    />
  );
}

// ------------------------------------------------------------------ launcher (owner only)

/** The floating "Talk to the CEO" button and its panel. Renders nothing for anyone but the owner. */
export function CeoChatLauncher() {
  const { data: me } = useMe();
  const [open, setOpen] = React.useState(false);
  const isOwner = (me as { role?: string } | undefined)?.role === "owner";

  React.useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_CEO_CHAT, onOpen);
    return () => window.removeEventListener(OPEN_CEO_CHAT, onOpen);
  }, []);

  if (!isOwner) return null;
  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="fixed bottom-5 right-5 z-40 flex items-center gap-2 rounded-full border border-amber-400/50 bg-[#1b1830] py-1.5 pl-1.5 pr-4 text-[13px] font-medium text-fg shadow-lg shadow-black/40 hover:border-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          <CeoAvatar size={32} />
          Talk to the CEO
          <Mic className="size-4 text-amber-400" aria-hidden />
        </button>
      )}
      {open && <CeoChatPanel onClose={() => setOpen(false)} />}
    </>
  );
}

// ------------------------------------------------------------------ the panel

function CeoChatPanel({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const data = useApiQuery<ChatData>(["ceo-chat"], "/api/v1/ceo/chat");
  const [text, setText] = React.useState("");
  const [pending, setPending] = React.useState<{ text: string; voice: boolean } | null>(null);
  const [confirmClear, setConfirmClear] = React.useState(false);
  const [langPick, setLangPick] = React.useState<string>(() => readPref("vos.ceo.lang", "auto"));
  const [readAloud, setReadAloud] = React.useState(() => readPref("vos.ceo.speak", "on") === "on");
  const [handsFree, setHandsFree] = React.useState(false);
  const [cinematic, setCinematic] = React.useState(() => readPref("vos.ceo.cinema", "on") === "on");
  const [stage, setStage] = React.useState(false);
  const [voiceStyle, setVoiceStyle] = React.useState<string>(() => readPref("vos.ceo.voice", "ultron"));
  const playbackRef = React.useRef<UltronPlayback | null>(null);
  const speakSeq = React.useRef(0);
  const ultronFailed = React.useRef(false);
  const [listening, setListening] = React.useState<"off" | "browser" | "recording" | "transcribing">("off");
  const [interim, setInterim] = React.useState("");
  const [speakingId, setSpeakingId] = React.useState<string | null>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const recRef = React.useRef<Recognition | null>(null);
  const mediaRef = React.useRef<{ rec: MediaRecorder; stream: MediaStream } | null>(null);
  const handsFreeRef = React.useRef(handsFree);
  React.useEffect(() => {
    handsFreeRef.current = handsFree;
  }, [handsFree]);
  const messages = data.data?.messages ?? [];
  const lang = resolveLang(langPick);
  const browserSR = React.useMemo(() => !!recognitionCtor(), []);
  const micAvailable = browserSR || (canRecord() && !!data.data?.serverTranscription);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending, interim]);

  // Voices load asynchronously in Chrome.
  React.useEffect(() => {
    if (!canSpeak()) return;
    window.speechSynthesis.getVoices();
    const h = () => window.speechSynthesis.getVoices();
    window.speechSynthesis.addEventListener?.("voiceschanged", h);
    return () => window.speechSynthesis.removeEventListener?.("voiceschanged", h);
  }, []);

  // Close: stop listening and speaking.
  React.useEffect(
    () => () => {
      recRef.current?.abort();
      if (mediaRef.current?.rec.state === "recording") mediaRef.current.rec.stop();
      mediaRef.current?.stream.getTracks().forEach((t) => t.stop());
      if (canSpeak()) window.speechSynthesis.cancel();
      playbackRef.current?.stop();
    },
    [],
  );

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  /** The browser's built-in voice, deepened. Used when the Ultron voice isn't set up or fails. */
  const speakWithBrowser = React.useCallback(
    (m: Pick<Message, "id" | "content">, then?: () => void) => {
      if (!canSpeak()) {
        setSpeakingId(null);
        return then?.();
      }
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(speakable(m.content));
      const vl = voiceLangFor(m.content, lang);
      u.lang = vl === lang.slice(0, 2) ? lang : vl;
      const v = pickVoice(vl);
      if (v) u.voice = v;
      u.rate = 0.94;
      u.pitch = voiceStyle === "clean" ? 1 : 0.6;
      u.onstart = () => voiceBus.startSimulated();
      u.onboundary = () => voiceBus.boundary();
      u.onend = () => {
        voiceBus.stop();
        setSpeakingId(null);
        then?.();
      };
      u.onerror = () => (voiceBus.stop(), setSpeakingId(null));
      setSpeakingId(m.id);
      window.speechSynthesis.speak(u);
    },
    [lang, voiceStyle],
  );

  const speak = React.useCallback(
    async (m: Pick<Message, "id" | "content">, then?: () => void) => {
      const seq = ++speakSeq.current;
      playbackRef.current?.stop();
      if (canSpeak()) window.speechSynthesis.cancel();
      const text = speakable(m.content);
      if (!text) return then?.();
      if (!data.data?.ultronVoice || ultronFailed.current) return speakWithBrowser(m, then);
      setSpeakingId(m.id);
      try {
        const mp3 = await fetchUltronAudio(text, lang);
        if (seq !== speakSeq.current) return; // something newer started meanwhile
        const amount = VOICE_STYLES.find((v) => v.value === voiceStyle)?.amount ?? 1;
        const p = await playUltron(mp3, amount);
        playbackRef.current = p;
        await p.done;
        if (playbackRef.current === p) playbackRef.current = null;
        if (seq !== speakSeq.current) return;
        setSpeakingId(null);
        then?.();
      } catch (err) {
        if (seq !== speakSeq.current) return;
        const status = (err as { status?: number }).status;
        // A setup problem (bad key, no key) won't fix itself this session: stop asking the server.
        if (status === 502 || status === 503) ultronFailed.current = true;
        toast.error(`${(err as Error).message} Using the browser's voice instead.`);
        speakWithBrowser(m, then);
      }
    },
    [data.data?.ultronVoice, lang, voiceStyle, speakWithBrowser],
  );
  const stopSpeaking = () => {
    speakSeq.current++;
    playbackRef.current?.stop();
    playbackRef.current = null;
    if (canSpeak()) window.speechSynthesis.cancel();
    voiceBus.stop();
    setSpeakingId(null);
  };

  const send = async (message: string, voice: boolean) => {
    const m = message.trim();
    if (!m || pending) return;
    unlockUltronAudio();
    setPending({ text: m, voice });
    setText("");
    setInterim("");
    try {
      const reply = await api.post<Message>("/api/v1/ceo/chat/send", { message: m, voice });
      await qc.invalidateQueries({ queryKey: ["ceo-chat"] });
      if (voice || readAloud) {
        // Hands-free: listen again once the CEO has finished speaking, unless it's waiting on a plan.
        const again = handsFreeRef.current && !reply.plan?.length ? () => startListening() : undefined;
        void speak(reply, again);
      }
    } catch (err) {
      setText(m);
      toast.error(errorText(err));
    } finally {
      setPending(null);
    }
  };

  // ---- microphone: the browser's own recognition when it has one, else record and transcribe on the server

  const startListening = () => {
    if (pending || listening !== "off") return;
    unlockUltronAudio();
    stopSpeaking();
    const Ctor = recognitionCtor();
    if (Ctor) {
      const rec = new Ctor();
      rec.lang = lang;
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      let finalText = "";
      rec.onresult = (e) => {
        let live = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) finalText += r[0].transcript;
          else live += r[0].transcript;
        }
        setInterim((finalText + " " + live).trim());
      };
      rec.onerror = (e) => {
        if (e.error === "not-allowed" || e.error === "service-not-allowed") void micBlockedHelp();
        else if (e.error !== "no-speech" && e.error !== "aborted") toast.error(`Couldn't hear you (${e.error}). Try again or type.`);
      };
      rec.onend = () => {
        recRef.current = null;
        setListening("off");
        const said = finalText.trim();
        if (said) void send(said, true);
        else setInterim("");
      };
      recRef.current = rec;
      setInterim("");
      setListening("browser");
      try {
        rec.start();
      } catch {
        setListening("off");
      }
      return;
    }
    void startRecording();
  };

  const startRecording = async () => {
    if (!canRecord()) return toast.error("This browser can't use the microphone. Use Chrome or Edge, or type.");
    if (!data.data?.serverTranscription) return toast.error("Voice needs Chrome or Edge here, or a free Groq key in the owner console for other browsers.");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const type = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find((t) => MediaRecorder.isTypeSupported?.(t));
      const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        mediaRef.current = null;
        const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
        if (blob.size < 1500) return setListening("off");
        setListening("transcribing");
        try {
          const form = new FormData();
          form.append("audio", blob, "voice");
          form.append("language", lang.slice(0, 2));
          const { text: said } = await api.upload<{ text: string }>("/api/v1/ceo/chat/transcribe", form);
          setListening("off");
          if (said.trim()) void send(said, true);
          else toast("I didn't catch anything. Try again a little closer to the mic.");
        } catch (err) {
          setListening("off");
          toast.error(errorText(err));
        }
      };
      mediaRef.current = { rec, stream };
      rec.start();
      setListening("recording");
    } catch {
      void micBlockedHelp();
      setListening("off");
    }
  };

  const stopListening = () => {
    if (recRef.current) recRef.current.stop();
    else if (mediaRef.current?.rec.state === "recording") mediaRef.current.rec.stop();
  };

  const approve = useAction((id: string) => api.post<Message>(`/api/v1/ceo/chat/messages/${id}/approve`), {
    invalidate: [["ceo-chat"], ["ceo"], ["team"]],
    success: (m) => (m.planStatus === "done" ? "Done: the CEO carried out the plan" : "Some steps need your attention"),
    onSuccess: (m) => {
      if (readAloud && m.result?.length) void speak({ id: `${m.id}-r`, content: m.result.map((r) => r.message).join(" ") });
    },
  });
  const dismiss = useAction((id: string) => api.post(`/api/v1/ceo/chat/messages/${id}/dismiss`), { invalidate: [["ceo-chat"]] });
  const clear = useAction(() => api.del("/api/v1/ceo/chat"), { invalidate: [["ceo-chat"]], success: "Chat cleared" });

  const micBusy = listening !== "off";
  const micLabel = listening === "transcribing" ? "Transcribing…" : micBusy ? "Stop and send" : "Speak to the CEO";

  return (
    <div role="dialog" aria-modal="false" aria-label="Talk to the CEO" className="fixed inset-0 z-50 flex flex-col bg-ink sm:inset-auto sm:bottom-5 sm:right-5 sm:h-[min(680px,calc(100vh-40px))] sm:w-[420px] sm:rounded-xl sm:border sm:border-amber-400/40 sm:shadow-2xl sm:shadow-black/50">
      <div className="flex items-center gap-3 border-b border-line-soft px-4 py-3">
        <CeoAvatar size={38} talking={!!speakingId} />
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-[14px] font-semibold"><Crown className="size-3.5 text-amber-400" aria-hidden /> Claude, CEO</p>
          <p className="truncate text-xs text-muted">
            {data.data ? `${data.data.ceo.members} team members${data.data.ceo.enabled ? "" : " · CEO turned off"}` : "Your AI team's CEO"} · only you can see this
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            const v = !cinematic;
            setCinematic(v);
            writePref("vos.ceo.cinema", v ? "on" : "off");
          }}
          aria-pressed={cinematic}
          title={cinematic ? "Cinematic avatar: on" : "Cinematic avatar: off"}
          className={cn("rounded-md p-1.5 hover:bg-raised", cinematic ? "text-red-400" : "text-muted hover:text-fg")}
          aria-label="Cinematic avatar"
        >
          <Clapperboard className="size-4" />
        </button>
        <button type="button" onClick={() => (unlockUltronAudio(), setStage(true))} className="rounded-md p-1.5 text-muted hover:bg-raised hover:text-fg" aria-label="Talk to the CEO full screen" title="Full screen">
          <Maximize2 className="size-4" />
        </button>
        <Link href="/ceo" onClick={onClose} className="rounded-md p-1.5 text-muted hover:bg-raised hover:text-fg" aria-label="Open the CEO office"><ScrollText className="size-4" /></Link>
        {messages.length > 0 && (
          <button type="button" onClick={() => setConfirmClear(true)} className="rounded-md p-1.5 text-muted hover:bg-raised hover:text-fg" aria-label="Clear the chat"><Trash2 className="size-4" /></button>
        )}
        <button type="button" onClick={onClose} className="rounded-md p-1.5 text-muted hover:bg-raised hover:text-fg" aria-label="Close"><X className="size-4" /></button>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line-soft px-4 py-2 text-xs text-muted">
        <label className="flex items-center gap-1.5">
          Language
          <Select aria-label="Language to speak and listen in" value={langPick} onChange={(e) => (setLangPick(e.target.value), writePref("vos.ceo.lang", e.target.value))} className="h-7 w-28 py-0 text-xs">
            {LANGS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
          </Select>
        </label>
        {(data.data?.ultronVoice || canSpeak()) && (
          <label className="flex items-center gap-1.5">
            Voice
            <Select aria-label="The CEO's voice" value={voiceStyle} onChange={(e) => (setVoiceStyle(e.target.value), writePref("vos.ceo.voice", e.target.value))} className="h-7 w-32 py-0 text-xs">
              {VOICE_STYLES.map((v) => <option key={v.value} value={v.value}>{v.label}</option>)}
            </Select>
          </label>
        )}
        {(data.data?.ultronVoice || canSpeak()) && (
          <label className="flex items-center gap-1.5">
            {readAloud ? <Volume2 className="size-3.5" aria-hidden /> : <VolumeX className="size-3.5" aria-hidden />} Read replies
            <Switch checked={readAloud} onCheckedChange={(v) => (setReadAloud(v), writePref("vos.ceo.speak", v ? "on" : "off"), v || stopSpeaking())} label="Read the CEO's replies aloud" />
          </label>
        )}
        {micAvailable && (
          <label className="flex items-center gap-1.5">
            Hands-free
            <Switch checked={handsFree} onCheckedChange={setHandsFree} label="Hands-free: listen again after each reply" />
          </label>
        )}
      </div>

      {cinematic && (
        <div className="border-b border-line-soft bg-black/60 py-2">
          <CeoCinematicStage variant="panel" thinking={!!pending} className="px-2" />
        </div>
      )}
      {data.data && !data.data.ultronVoice && voiceStyle !== "clean" && (
        <p className="border-b border-line-soft bg-amber-400/5 px-4 py-2 text-xs text-muted">
          For the real Ultron voice (OpenUltron&apos;s deep metallic voice), add a free Azure Speech key in{" "}
          <Link href="/admin?tab=keys&group=CEO%20voice" onClick={onClose} className="text-amber-400 underline">Owner console → Keys → CEO voice</Link>. Until then the CEO uses your browser&apos;s voice, deepened.
        </p>
      )}
      <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3" aria-live="polite">
        {data.isLoading ? (
          <SkeletonRows rows={3} />
        ) : data.error ? (
          <ErrorState error={data.error} onRetry={() => data.refetch()} />
        ) : messages.length === 0 && !pending ? (
          <div className="py-2 text-[13px] text-muted">
            <p>Ask me how the team is doing, or tell me what to do: review the team, run or pause a member, change the directives, apply upgrades. Tap the microphone to speak. I propose a plan first; nothing runs until you approve it.</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {EXAMPLES.map((e) => (
                <button key={e} type="button" onClick={() => send(e, false)} className="rounded-full border border-line-soft px-3 py-1 text-xs text-fg hover:border-amber-400 hover:bg-amber-400/10">{e}</button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="flex justify-end">
                <p className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-amber-400/12 px-3 py-2 text-[13px]">
                  {m.via === "voice" && <Mic className="mr-1 inline size-3 text-amber-400" aria-label="Spoken" />}
                  {m.content}
                </p>
              </div>
            ) : (
              <div key={m.id} className="flex gap-2.5">
                <CeoAvatar size={26} talking={speakingId === m.id} />
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="whitespace-pre-wrap text-[13px] leading-relaxed">{m.content}</p>
                  {m.plan && m.plan.length > 0 && (
                    <PlanCard m={m} onApprove={() => approve.mutate(m.id)} onDismiss={() => dismiss.mutate(m.id)} approving={approve.isPending && approve.variables === m.id} />
                  )}
                  <div className="flex items-center gap-2 text-[11px] text-faint">
                    <span>{fmtRelative(m.createdAt)}{m.provider ? ` · ${m.provider}` : ""}</span>
                    {(data.data?.ultronVoice || canSpeak()) && (
                      speakingId === m.id ? (
                        <button type="button" onClick={stopSpeaking} className="inline-flex items-center gap-0.5 text-amber-400"><Pause className="size-3" aria-hidden /> Stop</button>
                      ) : (
                        <button type="button" onClick={() => (unlockUltronAudio(), void speak(m))} className="inline-flex items-center gap-0.5 hover:text-fg"><Play className="size-3" aria-hidden /> Listen</button>
                      )
                    )}
                  </div>
                </div>
              </div>
            ),
          )
        )}
        {pending && (
          <>
            <div className="flex justify-end">
              <p className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-amber-400/12 px-3 py-2 text-[13px]">
                {pending.voice && <Mic className="mr-1 inline size-3 text-amber-400" aria-hidden />}
                {pending.text}
              </p>
            </div>
            <div className="flex items-center gap-2.5 text-[13px] text-muted">
              <CeoAvatar size={26} />
              <span className="motion-safe:animate-pulse">Checking the team…</span>
            </div>
          </>
        )}
        {micBusy && (
          <div className="flex justify-end">
            <p className="max-w-[85%] rounded-lg border border-dashed border-amber-400/60 px-3 py-2 text-[13px] text-muted">
              {listening === "transcribing" ? "Transcribing…" : interim || (listening === "recording" ? "Recording… tap the square when you're done." : "Listening…")}
            </p>
          </div>
        )}
      </div>

      <form
        className="flex items-end gap-2 border-t border-line-soft px-3 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text, false);
        }}
      >
        <button
          type="button"
          onClick={micBusy ? stopListening : startListening}
          disabled={!micAvailable || !!pending || listening === "transcribing"}
          title={micAvailable ? micLabel : "Voice needs Chrome or Edge (or a Groq key in the owner console for other browsers)"}
          aria-label={micAvailable ? micLabel : "Voice isn't available in this browser"}
          className={cn(
            "grid size-11 shrink-0 place-items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-40",
            micBusy ? "border-danger bg-danger/15 text-danger motion-safe:animate-pulse" : "border-amber-400/60 bg-amber-400/10 text-amber-400 hover:bg-amber-400/20",
          )}
        >
          {!micAvailable ? <MicOff className="size-5" /> : micBusy ? <Square className="size-4 fill-current" /> : <Mic className="size-5" />}
        </button>
        <label htmlFor="ceo-chat-input" className="sr-only">Message to the CEO</label>
        <Textarea
          id="ceo-chat-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(text, false);
            }
          }}
          rows={1}
          maxLength={8000}
          placeholder="Type, or tap the mic and speak"
          className="min-h-11 flex-1 resize-none"
          disabled={!!pending}
        />
        <Button type="submit" variant="primary" loading={!!pending && !pending.voice} disabled={!text.trim() || !!pending} aria-label="Send">
          <Send />
        </Button>
      </form>

      {stage && (
        <CeoCinematicFullscreen
          onClose={() => setStage(false)}
          thinking={!!pending}
          listening={listening}
          micAvailable={micAvailable}
          onMic={startListening}
          onStopMic={stopListening}
          liveText={interim}
        />
      )}
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear the chat with the CEO?"
        description="The conversation is deleted. Reviews, directives and your team stay as they are."
        confirmLabel="Clear chat"
        loading={clear.isPending}
        onConfirm={() => {
          clear.mutate(undefined);
          setConfirmClear(false);
        }}
      />
    </div>
  );
}

function ActionLine({ a }: { a: PlanAction }) {
  const icon = (I: typeof Sparkles, cls = "text-amber-400") => <I className={cn("mt-0.5 size-4 shrink-0", cls)} aria-hidden />;
  switch (a.type) {
    case "run_review":
      return <>{icon(Sparkles)}<p className="min-w-0 flex-1 font-medium">Review the whole team now</p></>;
    case "set_directives":
      return (
        <>
          {icon(ScrollText)}
          <div className="min-w-0 flex-1">
            <p className="font-medium">Replace the team&apos;s directives with:</p>
            <p className="mt-0.5 whitespace-pre-wrap text-xs text-muted">{a.directives || "(none)"}</p>
          </div>
        </>
      );
    case "run_member":
      return <>{icon(Play)}<p className="min-w-0 flex-1 font-medium">{a.agentName} does their task now</p></>;
    case "pause_member":
      return <>{icon(Pause, "text-warning")}<p className="min-w-0 flex-1 font-medium">Pause {a.agentName}</p></>;
    case "resume_member":
      return <>{icon(Play)}<p className="min-w-0 flex-1 font-medium">Put {a.agentName} back to work</p></>;
    case "apply_upgrades":
      return <>{icon(Wand2)}<p className="min-w-0 flex-1 font-medium">Apply {a.count} upgrade{a.count > 1 ? "s" : ""}{a.agentName ? ` for ${a.agentName}` : ""}</p></>;
    case "dismiss_upgrades":
      return <>{icon(X, "text-muted")}<p className="min-w-0 flex-1 font-medium">Dismiss {a.count} upgrade{a.count > 1 ? "s" : ""}{a.agentName ? ` for ${a.agentName}` : ""}</p></>;
  }
}

function PlanCard({ m, onApprove, onDismiss, approving }: { m: Message; onApprove: () => void; onDismiss: () => void; approving: boolean }) {
  const plan = m.plan ?? [];
  const results = m.result ?? [];
  const open = m.planStatus === "proposed";
  return (
    <div className={cn("rounded-lg border p-3", open ? "border-amber-400/40 bg-amber-400/5" : "border-line-soft bg-panel")}>
      <p className="mb-2 text-xs font-medium text-muted">
        {open ? `Plan: ${plan.length} step${plan.length > 1 ? "s" : ""} waiting for your approval` : m.planStatus === "dismissed" ? "Plan dismissed" : m.planStatus === "done" ? "Plan carried out" : approving ? "Working…" : "Plan carried out with problems"}
      </p>
      <ol className="space-y-2">
        {plan.map((a, i) => {
          const r = results[i];
          return (
            <li key={i} className="rounded-md border border-line-soft bg-ink-2/40 p-2.5 text-[13px]">
              <div className="flex items-start gap-2"><ActionLine a={a} /></div>
              {r && (
                <p className={cn("mt-1.5 flex items-start gap-1 text-xs", r.ok ? "text-success" : "text-danger")}>
                  {r.ok ? <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden /> : <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
                  <span className="flex-1">{r.message}</span>
                </p>
              )}
            </li>
          );
        })}
      </ol>
      {open && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="primary" onClick={onApprove} loading={approving}><Check /> Approve and run</Button>
          <Button size="sm" variant="ghost" onClick={onDismiss} disabled={approving}><X /> Dismiss</Button>
        </div>
      )}
    </div>
  );
}
