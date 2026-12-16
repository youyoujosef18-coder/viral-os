"use client";

/**
 * The CEO's Ultron voice in the browser. The server returns Microsoft's Christopher neural voice
 * (deepened, slower); this adds OpenUltron's metallic layer, sample for sample the recipe of its
 * ultron_voice.fx(): y = x + k·(0.32·comb + 0.28·late + 0.55·low + 0.12·ring), peak-levelled to 0.9.
 *   comb: ~118 Hz feedback comb (8.5 ms, feedback 0.5) for the hollow metal-mask ring
 *   late: a second copy 21 ms later, the layered "many voices"
 *   low:  2nd-order Butterworth low-pass at 260 Hz for the deep body
 *   ring: ring modulation at 46 Hz for the faint digital buzz
 * It runs on the whole decoded reply at once (a few milliseconds), like the original, rather than as a
 * Web Audio graph: browsers add a 128-sample delay inside feedback loops, which would detune the comb.
 */

import { voiceBus, voiceEnvelope } from "./voice-bus";

export type UltronPlayback = { stop: () => void; done: Promise<void> };

/** OpenUltron's fx() on mono samples. `k` 0 = clean voice, 1 = the default, 2 = heavy. */
export function ultronFx(x: Float32Array, sr: number, k = 1): Float32Array {
  if (k <= 0) return x.slice();
  const n = x.length;
  const d = Math.floor(sr * 0.0085);
  const lateBy = Math.floor(sr * 0.021);
  // scipy.signal.butter(2, 260 / (sr / 2)): bilinear-transform Butterworth low-pass
  const wc = Math.tan((Math.PI * 260) / sr);
  const a0 = 1 + Math.SQRT2 * wc + wc * wc;
  const b0 = (wc * wc) / a0, b1 = (2 * wc * wc) / a0, b2 = b0;
  const a1 = (2 * (wc * wc - 1)) / a0, a2 = (1 - Math.SQRT2 * wc + wc * wc) / a0;

  const comb = new Float32Array(n);
  const y = new Float32Array(n);
  let l1 = 0, l2 = 0, x1 = 0, x2 = 0, peak = 0;
  const w = (2 * Math.PI * 46) / sr;
  for (let i = 0; i < n; i++) {
    const xi = x[i];
    comb[i] = xi + (i >= d ? 0.5 * comb[i - d] : 0);
    const low = b0 * xi + b1 * x1 + b2 * x2 - a1 * l1 - a2 * l2;
    x2 = x1;
    x1 = xi;
    l2 = l1;
    l1 = low;
    const late = i >= lateBy ? x[i - lateBy] : 0;
    const ring = xi * Math.sin(w * i);
    const v = xi + k * (0.32 * comb[i] + 0.28 * late + 0.55 * low + 0.12 * ring);
    y[i] = v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  const g = 0.9 / (peak || 1);
  for (let i = 0; i < n; i++) y[i] *= g;
  return y;
}

let ctx: AudioContext | null = null;
function audioContext() {
  if (!ctx) {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) throw new Error("This browser can't play the Ultron voice.");
    ctx = new Ctor();
  }
  return ctx;
}

/** Call from a click or tap so the browser lets audio play later (iOS and Chrome autoplay rules). */
export function unlockUltronAudio() {
  try {
    const c = audioContext();
    if (c.state === "suspended") void c.resume();
  } catch {
    /* no Web Audio */
  }
}

/** Fetch the reply in the Ultron voice. Throws with the server's message when it can't. */
export async function fetchUltronAudio(text: string, lang: string): Promise<ArrayBuffer> {
  const res = await fetch("/api/v1/ceo/chat/speak", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, lang }), credentials: "same-origin" });
  if (!res.ok) {
    let msg = `The Ultron voice isn't available (${res.status}).`;
    try {
      msg = ((await res.json()) as { error?: { message?: string } }).error?.message ?? msg;
    } catch {
      /* not JSON */
    }
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return res.arrayBuffer();
}

/** Play MP3 bytes in the Ultron voice. `amount` 0 = clean, 1 = OpenUltron's default, 2 = heavy. */
export async function playUltron(mp3: ArrayBuffer, amount = 1): Promise<UltronPlayback> {
  const c = audioContext();
  if (c.state === "suspended") await c.resume();
  const decoded = await c.decodeAudioData(mp3.slice(0));
  const mono = new Float32Array(decoded.length);
  for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
    const data = decoded.getChannelData(ch);
    for (let i = 0; i < mono.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
  }
  return playUltronSamples(mono, decoded.sampleRate, amount);
}

/** Play mono samples through the Ultron effect, driving the avatar's mouth from them. */
export async function playUltronSamples(mono: Float32Array, sampleRate: number, amount = 1): Promise<UltronPlayback> {
  const c = audioContext();
  if (c.state === "suspended") await c.resume();
  const out = c.createBuffer(1, mono.length, sampleRate);
  const voiced = ultronFx(mono, sampleRate, amount);
  out.getChannelData(0).set(voiced);
  const env = voiceEnvelope(voiced, sampleRate);
  const src = c.createBufferSource();
  src.buffer = out;
  // The analyser lets the cinematic avatar move its mouth with the voice.
  const analyser = c.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.5;
  src.connect(analyser).connect(c.destination);
  let finish: () => void = () => {};
  const done = new Promise<void>((r) => (finish = r));
  src.addEventListener("ended", () => {
    voiceBus.stop();
    finish();
  });
  // Start on a known audio-clock time so the mouth can follow the exact sample being heard.
  const start = c.currentTime + 0.05;
  voiceBus.attach(analyser, { ctx: c, start, hop: 0.01, env });
  src.start(start);
  return {
    done,
    stop: () => {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
    },
  };
}
