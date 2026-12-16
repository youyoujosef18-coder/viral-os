"use client";

/**
 * What the CEO's voice is doing right now, for the cinematic avatar: whether he's speaking and how loud
 * (0..1), read every animation frame.
 * The Ultron voice: its loudness envelope is computed from the decoded audio before it plays, and read
 * at the moment each sample actually reaches the speakers (AudioContext.getOutputTimestamp), slightly
 * ahead as real mouths move just before the sound. That keeps the lips on the voice, whatever the
 * device's audio delay. Its spectrum (for the waves) comes from an AnalyserNode.
 * The browser's own voice can't be measured, so it gets a speech-like envelope instead, nudged by its
 * word-boundary events.
 */

export type VoiceEnvelope = { ctx: AudioContext; start: number; hop: number; env: Float32Array };

/** Mouths open a little before the sound is heard. */
const LEAD_S = 0.045;

/** Loudness per 10 ms of the audio, smoothed like a jaw (quick to open, slower to close), normalised 0..1. */
export function voiceEnvelope(samples: Float32Array, sampleRate: number, hop = 0.01): Float32Array {
  const hopN = Math.max(1, Math.round(sampleRate * hop));
  const win = Math.round(sampleRate * 0.025);
  const n = Math.ceil(samples.length / hopN);
  const raw = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const c = k * hopN;
    const a = Math.max(0, c - (win >> 1));
    const b = Math.min(samples.length, c + (win >> 1));
    let sum = 0;
    for (let i = a; i < b; i++) sum += samples[i] * samples[i];
    raw[k] = b > a ? Math.sqrt(sum / (b - a)) : 0;
  }
  const sorted = Array.from(raw).sort((x, y) => x - y);
  const ref = sorted[Math.floor(sorted.length * 0.95)] || 1;
  const floor = ref * 0.12;
  const out = new Float32Array(n);
  let v = 0;
  for (let k = 0; k < n; k++) {
    const x = Math.max(0, Math.min(1, (raw[k] - floor) / (ref - floor)));
    v += (x - v) * (x > v ? 0.7 : 0.28);
    out[k] = v;
  }
  return out;
}

type Listener = () => void;
const listeners = new Set<Listener>();
let analyser: AnalyserNode | null = null;
let envelope: VoiceEnvelope | null = null;
let simulated = false;
let lastBoundary = 0;
let speaking = false;
let timeBuf: Float32Array<ArrayBuffer> | null = null;

function setSpeaking(v: boolean) {
  if (speaking === v) return;
  speaking = v;
  listeners.forEach((l) => l());
}

export const voiceBus = {
  /** The Ultron voice started: measure it. */
  attach(a: AnalyserNode, env?: VoiceEnvelope) {
    analyser = a;
    envelope = env ?? null;
    simulated = false;
    timeBuf = new Float32Array(a.fftSize);
    setSpeaking(true);
  },
  /** The browser's voice started: no audio to measure. */
  startSimulated() {
    analyser = null;
    envelope = null;
    simulated = true;
    lastBoundary = performance.now();
    setSpeaking(true);
  },
  /** A word began (browser voice). */
  boundary() {
    lastBoundary = performance.now();
  },
  stop() {
    analyser = null;
    envelope = null;
    simulated = false;
    setSpeaking(false);
  },
  isSpeaking: () => speaking,
  /** True when the level comes from the real audio on the audio clock (no smoothing needed). */
  isPrecise: () => !!envelope,
  subscribe(l: Listener) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  /** Loudness of the voice right now, 0..1. */
  level(now = performance.now()): number {
    if (envelope) {
      const { ctx, start, hop, env } = envelope;
      // The time of the sample at the speakers right now, on the audio clock.
      let heard = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
      const ts = ctx.getOutputTimestamp?.();
      if (ts && ts.contextTime !== undefined && ts.performanceTime !== undefined && ts.performanceTime > 0) heard = ts.contextTime + (now - ts.performanceTime) / 1000;
      const pos = (heard - start + LEAD_S) / hop;
      if (pos < 0 || pos >= env.length - 1) return 0;
      const i = Math.floor(pos);
      const f = pos - i;
      return env[i] * (1 - f) + env[i + 1] * f;
    }
    if (analyser && timeBuf) {
      analyser.getFloatTimeDomainData(timeBuf);
      let sum = 0;
      for (let i = 0; i < timeBuf.length; i++) sum += timeBuf[i] * timeBuf[i];
      const rms = Math.sqrt(sum / timeBuf.length);
      return Math.max(0, Math.min(1, (rms - 0.012) * 5.5));
    }
    if (simulated) {
      // Syllables at ~4–6 per second, louder just after each word starts.
      const t = now / 1000;
      const syll = 0.5 + 0.5 * Math.sin(t * 2 * Math.PI * 4.7) * Math.sin(t * 2 * Math.PI * 1.3 + 1);
      const word = Math.max(0, 1 - (now - lastBoundary) / 420);
      return Math.max(0, Math.min(1, 0.25 + 0.45 * syll + 0.35 * word));
    }
    return 0;
  },
  /** Fill `out` (0..255 per band) with the voice's spectrum, or a gentle idle shimmer when silent. */
  spectrum(out: Uint8Array<ArrayBuffer>, now = performance.now()) {
    if (analyser) {
      if (out.length === analyser.frequencyBinCount) analyser.getByteFrequencyData(out);
      else {
        const full = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(full);
        // Speech lives in the lower third of the bins.
        const span = Math.floor(full.length / 3);
        for (let i = 0; i < out.length; i++) out[i] = full[Math.floor((i / out.length) * span)];
      }
      return;
    }
    const lvl = simulated ? voiceBus.level(now) : 0;
    const t = now / 1000;
    for (let i = 0; i < out.length; i++) {
      const idle = 18 + 10 * Math.sin(t * 1.6 + i * 0.45);
      const talk = simulated ? lvl * (150 + 90 * Math.sin(t * 9 + i * 0.9)) * (1 - i / (out.length * 1.4)) : 0;
      out[i] = Math.max(0, Math.min(255, idle + talk));
    }
  },
};
