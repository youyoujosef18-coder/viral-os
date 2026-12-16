"use client";

import * as React from "react";
import { Mic, Square, X } from "lucide-react";
import { voiceBus } from "./voice-bus";
import { cn } from "@/lib/client/utils";

/**
 * The CEO's cinematic avatar: frames of the (muted) Ultron video, picked every 1/24 s so the mouth opening
 * matches the loudness of what he is saying right now, with glowing eyes and sound waves on both sides.
 * Silent, he idles with his mouth closed and his head drifting slightly, so he never looks frozen.
 */

type Mouth = { sheet: string; baseFrame: number; patch: { x: number; y: number; w: number; h: number }; levels: number[] };
type Manifest = { fps: number; frameWidth: number; frameHeight: number; cols: number; rows: number; perSheet: number; frames: number; sheets: string[]; openness: number[]; mouth?: Mouth };
/**
 * `mouthImg`: mouth shapes from closed to wide open, cut from the video, aligned to the base frame's face
 * and feathered. While he speaks, the head holds the base frame and the mouth shape follows the voice:
 * any shape can show on any frame, so the lips keep up with the sound.
 */
type Atlas = { m: Manifest; images: (HTMLImageElement | null)[]; mouthImg: HTMLImageElement | null };

const BASE = "/ceo-avatar/";
// Eye centres in a 600×450 frame (from the source video's 1280×720 frames).
const EYES: [number, number][] = [[237, 199], [343, 199]];

let atlasPromise: Promise<Atlas> | null = null;
/** Load the manifest, then the sheets one by one; frames on sheets still loading are skipped. */
function loadAtlas(): Promise<Atlas> {
  atlasPromise ??= fetch(`${BASE}manifest.json`)
    .then((r) => {
      if (!r.ok) throw new Error("avatar manifest missing");
      return r.json() as Promise<Manifest>;
    })
    .then((m) => {
      const atlas: Atlas = { m, images: m.sheets.map(() => null), mouthImg: null };
      const load = (file: string, done: (img: HTMLImageElement) => void) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.decoding = "async";
          img.onload = () => {
            done(img);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = BASE + file;
        });
      // The speaking face first (its sheet and the mouths), then the rest for idle poses.
      const baseSheet = m.mouth ? Math.floor(m.mouth.baseFrame / m.perSheet) : 0;
      const order = [baseSheet, ...m.sheets.map((_, i) => i).filter((i) => i !== baseSheet)];
      void (m.mouth ? load(m.mouth.sheet, (img) => (atlas.mouthImg = img)) : Promise.resolve()).then(() =>
        order.reduce<Promise<void>>((p, i) => p.then(() => load(m.sheets[i], (img) => (atlas.images[i] = img))), Promise.resolve()),
      );
      return atlas;
    })
    .catch((err) => {
      atlasPromise = null;
      throw err;
    });
  return atlasPromise;
}

const REDUCED = "(prefers-reduced-motion: reduce)";
function useReducedMotion() {
  return React.useSyncExternalStore(
    (cb) => {
      const q = window.matchMedia(REDUCED);
      q.addEventListener("change", cb);
      return () => q.removeEventListener("change", cb);
    },
    () => window.matchMedia(REDUCED).matches,
    () => false,
  );
}

export function useCeoSpeaking() {
  return React.useSyncExternalStore(voiceBus.subscribe, voiceBus.isSpeaking, () => false);
}

function fitCanvas(c: HTMLCanvasElement) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(c.clientWidth * dpr));
  const h = Math.max(1, Math.round(c.clientHeight * dpr));
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  return { w, h, dpr };
}

/** Bars on one side: mirrored around the middle line, lowest pitches next to the face. */
function drawWaves(c: HTMLCanvasElement, bands: Float32Array, side: "left" | "right", thinking: number, now: number) {
  const ctx = c.getContext("2d");
  if (!ctx) return;
  const { w, h, dpr } = fitCanvas(c);
  ctx.clearRect(0, 0, w, h);
  const n = bands.length;
  const gap = Math.max(2 * dpr, (w / n) * 0.38);
  const bw = Math.max(1.5 * dpr, w / n - gap);
  const mid = h / 2;
  ctx.shadowColor = "rgba(255,60,40,0.85)";
  ctx.shadowBlur = 10 * dpr;
  for (let i = 0; i < n; i++) {
    const scan = thinking ? 0.18 * Math.max(0, Math.cos((now / 260 - i * 0.55) % (Math.PI * 2))) : 0;
    const v = Math.max(bands[i], scan);
    const bh = Math.max(2 * dpr, v * h * 0.92);
    const pos = side === "left" ? n - 1 - i : i; // i = 0 sits next to the avatar
    const x = pos * (bw + gap) + gap / 2;
    const fade = 1 - (i / n) * 0.55;
    const g = ctx.createLinearGradient(0, mid - bh / 2, 0, mid + bh / 2);
    g.addColorStop(0, `rgba(255,140,70,${0.15 * fade})`);
    g.addColorStop(0.5, `rgba(255,55,40,${0.95 * fade})`);
    g.addColorStop(1, `rgba(255,140,70,${0.15 * fade})`);
    ctx.fillStyle = g;
    const r = Math.min(bw / 2, 3 * dpr);
    ctx.beginPath();
    ctx.roundRect(x, mid - bh / 2, bw, bh, r);
    ctx.fill();
  }
}

type StageProps = { variant: "panel" | "fullscreen"; thinking?: boolean; className?: string };

/** The avatar with sound waves left and right. */
export function CeoCinematicStage({ variant, thinking = false, className }: StageProps) {
  const face = React.useRef<HTMLCanvasElement>(null);
  const left = React.useRef<HTMLCanvasElement>(null);
  const right = React.useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const reduced = useReducedMotion();
  const thinkingRef = React.useRef(thinking);
  React.useEffect(() => {
    thinkingRef.current = thinking;
  }, [thinking]);

  React.useEffect(() => {
    let atlas: Atlas | null = null;
    let raf = 0;
    let alive = true;
    let cur = -1; // frame on screen
    let fadeFrom = -1; // frame fading out (head-pose changes and the end of a sentence)
    let fadeStart = 0;
    let fadeMs = 0;
    let acc = 0;
    let last = performance.now();
    let mouth = 0;
    let shown = false;
    let wasSpeaking = false;
    let nextPose = 0;
    const nBands = variant === "fullscreen" ? 28 : 14;
    const raw = new Uint8Array(nBands);
    const bands = new Float32Array(nBands);

    loadAtlas()
      .then((a) => {
        if (!alive) return;
        atlas = a;
      })
      .catch(() => alive && setFailed(true));

    const loaded = (a: Atlas, idx: number) => !!a.images[Math.floor(idx / a.m.perSheet)];
    /** Frames with the mouth shut: the only ones shown while he is silent. */
    const closedFrames = (a: Atlas) => a.m.openness.map((o, i) => (o < 0.12 && loaded(a, i) ? i : -1)).filter((i) => i >= 0);

    const show = (idx: number, now: number, ms: number) => {
      if (idx === cur) return;
      fadeFrom = cur;
      fadeStart = now;
      fadeMs = ms;
      cur = idx;
    };

    /** While speaking: the nearby frame whose mouth opening matches the voice. */
    const pickSpeaking = (a: Atlas, target: number) => {
      const { openness, frames } = a.m;
      let best = -1;
      let bestCost = Infinity;
      for (let k = 1; k <= 10; k++) {
        const idx = (cur + k) % frames;
        if (!loaded(a, idx)) continue;
        // Prefer the nearest frame so the head moves smoothly.
        const cost = Math.abs(openness[idx] - target) + k * 0.014;
        if (cost < bestCost) {
          bestCost = cost;
          best = idx;
        }
      }
      if (best >= 0) {
        fadeFrom = -1;
        cur = best;
      }
    };

    /** Silent: settle on the closed-mouth frame nearest to where he is (or, now and then, another pose). */
    const closedNear = (a: Atlas, from: number, random: boolean) => {
      const closed = closedFrames(a);
      if (!closed.length) return from;
      if (random) return closed[Math.floor(Math.random() * closed.length)];
      const n = a.m.frames;
      return closed.reduce((b, i) => ((i - from + n) % n < (b - from + n) % n ? i : b), closed[0]);
    };

    const drawFrame = (ctx: CanvasRenderingContext2D, a: Atlas, idx: number, alpha: number, x: number, y: number, dw: number, dh: number) => {
      const img = a.images[Math.floor(idx / a.m.perSheet)];
      if (!img || alpha <= 0) return;
      const { frameWidth: fw, frameHeight: fh, cols, perSheet } = a.m;
      const local = idx % perSheet;
      ctx.globalAlpha = alpha;
      ctx.drawImage(img, (local % cols) * fw, Math.floor(local / cols) * fh, fw, fh, x, y, dw, dh);
      ctx.globalAlpha = 1;
    };

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const speaking = voiceBus.isSpeaking();
      const lvl = speaking ? Math.min(1, voiceBus.level(now) * (voiceBus.isPrecise() ? 1 : 1.15)) : 0;
      // The real voice is already shaped like a jaw on the audio clock: use it as is. The browser
      // voice's estimate gets smoothed: fast to open, a little slower to close.
      if (voiceBus.isPrecise() || !speaking) mouth = lvl;
      else mouth += (lvl - mouth) * Math.min(1, dt * (lvl > mouth ? 26 : 12));
      const think = thinkingRef.current ? 0.5 + 0.5 * Math.sin(now / 380) : 0;

      // Waves only move with sound; silent, they lie flat with a faint pulse.
      voiceBus.spectrum(raw, now);
      for (let i = 0; i < nBands; i++) {
        const v = speaking ? (raw[i] / 255) ** 1.25 : 0.025 + (reduced ? 0 : 0.012 * Math.sin(now / 900 + i * 0.5));
        bands[i] += (v - bands[i]) * Math.min(1, dt * (v > bands[i] ? 30 : 9));
      }
      if (left.current) drawWaves(left.current, bands, "left", think, now);
      if (right.current) drawWaves(right.current, bands, "right", think, now);

      const a = atlas;
      const c = face.current;
      if (!a || !c) return;
      const mouthRig = a.m.mouth && a.mouthImg && loaded(a, a.m.mouth.baseFrame) ? a.m.mouth : null;
      if (cur < 0) {
        if (mouthRig) cur = mouthRig.baseFrame;
        else if (a.images.some(Boolean)) cur = closedNear(a, 0, false);
        else return;
      }
      if (!shown) {
        shown = true;
        setReady(true);
      }

      if (speaking && mouthRig) {
        // Hold the speaking face; the mouth is drawn on top below.
        if (cur !== mouthRig.baseFrame && fadeFrom < 0) show(mouthRig.baseFrame, now, 140);
      } else if (speaking) {
        acc += dt;
        while (acc >= 1 / a.m.fps) {
          acc -= 1 / a.m.fps;
          pickSpeaking(a, mouth);
        }
      } else {
        acc = 0;
        if ((wasSpeaking && !mouthRig) || a.m.openness[cur] >= 0.12) {
          // He just finished: close the mouth softly.
          show(closedNear(a, cur, false), now, 260);
          nextPose = now + 5000 + Math.random() * 4000;
        } else if (!reduced && now > nextPose) {
          // Shift his pose now and then, slowly, mouth still shut.
          show(closedNear(a, cur, true), now, 1400);
          nextPose = now + 6000 + Math.random() * 5000;
        }
      }
      wasSpeaking = speaking;

      const ctx = c.getContext("2d");
      if (!ctx) return;
      const { w, h } = fitCanvas(c);
      const { frameWidth: fw, frameHeight: fh } = a.m;
      // Alive: slow sway, a slight tilt from the neck, breathing. Calmer while he talks.
      const m = reduced ? 0 : speaking ? 0.45 : 1;
      const t = now / 1000;
      const tx = (Math.sin(t / 3.3) * 0.011 + Math.sin(t / 7.1) * 0.006) * w * m;
      const ty = Math.sin(t / 2.6) * 0.006 * h * m;
      const rot = (Math.sin(t / 4.1) * 0.011 + Math.sin(t / 9.3) * 0.005) * m;
      const scale = Math.min(w / fw, h / fh) * (1.03 + (reduced ? 0 : 0.01 * Math.sin(t / 1.9) + 0.008 * Math.sin(t / 8.7)));
      const dw = fw * scale;
      const dh = fh * scale;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.translate(w / 2 + tx, h + ty);
      ctx.rotate(rot);
      const x = -dw / 2;
      const y = -dh + dh * 0.015; // shoulders on the bottom edge, pivot at the neck
      const f = fadeFrom >= 0 && fadeMs > 0 ? Math.min(1, (now - fadeStart) / fadeMs) : 1;
      if (f < 1) drawFrame(ctx, a, fadeFrom, 1, x, y, dw, dh);
      else fadeFrom = -1;
      drawFrame(ctx, a, cur, f, x, y, dw, dh);

      // The mouth, following the voice: blend the two nearest shapes for the current opening.
      if (mouthRig && a.mouthImg && cur === mouthRig.baseFrame && mouth > 0.01) {
        const lv = mouthRig.levels;
        const target = Math.min(1, mouth ** 0.85);
        let k = 0;
        while (k < lv.length - 2 && lv[k + 1] <= target) k++;
        const frac = Math.max(0, Math.min(1, (target - lv[k]) / (lv[k + 1] - lv[k] || 1)));
        const { x: px, y: py, w: pw, h: ph } = mouthRig.patch;
        const tx = x + px * scale;
        const ty = y + py * scale;
        const put = (idx: number, alpha: number) => {
          if (idx <= 0 || alpha <= 0.001) return; // shape 0 is the base face itself
          ctx.globalAlpha = alpha * f;
          ctx.drawImage(a.mouthImg!, idx * pw, 0, pw, ph, tx, ty, pw * scale, ph * scale);
        };
        put(k, 1);
        put(k + 1, frac);
        ctx.globalAlpha = 1;
      }

      // Eyes: glow with his voice, breathe softly when idle, pulse while he thinks.
      const idleGlow = reduced ? 0 : 0.08 * (0.5 + 0.5 * Math.sin(t / 1.7));
      const glow = 0.12 + idleGlow + 0.55 * mouth + 0.35 * think;
      ctx.globalCompositeOperation = "lighter";
      for (const [ex, ey] of EYES) {
        const gx = x + ex * scale;
        const gy = y + ey * scale;
        const r = 26 * scale;
        const g = ctx.createRadialGradient(gx, gy, 0, gx, gy, r);
        g.addColorStop(0, `rgba(255,70,50,${0.55 * glow})`);
        g.addColorStop(0.45, `rgba(255,40,30,${0.22 * glow})`);
        g.addColorStop(1, "rgba(255,30,20,0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(gx, gy, r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalCompositeOperation = "source-over";
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
    };
  }, [variant, reduced]);

  const full = variant === "fullscreen";
  return (
    <div className={cn("relative flex items-center justify-center", className)} aria-hidden>
      <canvas ref={left} className={cn("min-w-0 flex-1", full ? "h-[38vh]" : "h-24")} />
      <div className={cn("relative shrink-0", full ? "aspect-[4/3] h-[min(80vh,72vw)]" : "aspect-[4/3] h-48")}>
        <canvas
          ref={face}
          className="absolute inset-0 size-full"
          style={{
            // The video's background is near-black, not black: crush it and fade the edges so only the avatar shows.
            filter: "brightness(0.97) contrast(1.16)",
            maskImage: "radial-gradient(ellipse 56% 64% at 50% 52%, #000 62%, transparent 100%)",
            WebkitMaskImage: "radial-gradient(ellipse 56% 64% at 50% 52%, #000 62%, transparent 100%)",
          }}
        />
        {!ready && (
          <div className="absolute inset-0 grid place-items-center">
            <span className={cn("rounded-full border border-red-500/40 motion-safe:animate-ping", full ? "size-24" : "size-10")} />
            <span className="absolute text-[11px] text-red-300/70">{failed ? "Avatar unavailable" : "Waking up…"}</span>
          </div>
        )}
      </div>
      <canvas ref={right} className={cn("min-w-0 flex-1", full ? "h-[38vh]" : "h-24")} />
    </div>
  );
}

type FullscreenProps = {
  onClose: () => void;
  thinking: boolean;
  listening: "off" | "browser" | "recording" | "transcribing";
  micAvailable: boolean;
  onMic: () => void;
  onStopMic: () => void;
  liveText: string;
};

/** Full screen: nothing but the avatar talking, with the waves; a quiet mic and close button. */
export function CeoCinematicFullscreen({ onClose, thinking, listening, micAvailable, onMic, onStopMic, liveText }: FullscreenProps) {
  const root = React.useRef<HTMLDivElement>(null);
  const closing = React.useRef(false);
  const close = React.useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    onClose();
  }, [onClose]);

  React.useEffect(() => {
    const el = root.current;
    // The browser's real full screen; if it's refused, the overlay still fills the window.
    if (el?.requestFullscreen && !document.fullscreenElement) void el.requestFullscreen().catch(() => {});
    const onFs = () => {
      if (!document.fullscreenElement) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("fullscreenchange", onFs);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      window.removeEventListener("keydown", onKey);
    };
  }, [close]);

  const busy = listening !== "off";
  return (
    <div ref={root} role="dialog" aria-label="The CEO, full screen" className="fixed inset-0 z-[60] flex flex-col items-center justify-center bg-black">
      <CeoCinematicStage variant="fullscreen" thinking={thinking} className="w-full px-[3vw]" />
      {busy && <p className="absolute bottom-28 max-w-[70vw] text-center text-sm text-red-200/80">{listening === "transcribing" ? "Transcribing…" : liveText || "Listening…"}</p>}
      <div className="absolute bottom-8 flex items-center gap-4">
        {micAvailable && (
          <button
            type="button"
            onClick={busy ? onStopMic : onMic}
            disabled={listening === "transcribing" || thinking}
            aria-label={busy ? "Stop and send" : "Speak to the CEO"}
            className={cn(
              "grid size-14 place-items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400 disabled:opacity-40",
              busy ? "border-red-500 bg-red-500/20 text-red-300 motion-safe:animate-pulse" : "border-white/15 bg-white/5 text-white/60 hover:border-red-500/60 hover:text-red-300",
            )}
          >
            {busy ? <Square className="size-5 fill-current" /> : <Mic className="size-6" />}
          </button>
        )}
      </div>
      <button type="button" onClick={close} aria-label="Leave full screen" className="absolute right-5 top-5 rounded-full p-2 text-white/35 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400">
        <X className="size-6" />
      </button>
    </div>
  );
}
