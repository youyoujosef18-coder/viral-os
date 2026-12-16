"use client";

/**
 * What the CEO's voice is doing right now, for the cinematic avatar: whether he's speaking and how loud
 * (0..1), read every animation frame. The Ultron voice plays through Web Audio, so its real loudness
 * and spectrum come from an AnalyserNode. The browser's own voice can't be measured, so it gets a
 * speech-like envelope instead, nudged by its word-boundary events.
 */

type Listener = () => void;
const listeners = new Set<Listener>();
let analyser: AnalyserNode | null = null;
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
  attach(a: AnalyserNode) {
    analyser = a;
    simulated = false;
    timeBuf = new Float32Array(a.fftSize);
    setSpeaking(true);
  },
  /** The browser's voice started: no audio to measure. */
  startSimulated() {
    analyser = null;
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
    simulated = false;
    setSpeaking(false);
  },
  isSpeaking: () => speaking,
  subscribe(l: Listener) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  /** Loudness of the voice right now, 0..1. */
  level(now = performance.now()): number {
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
