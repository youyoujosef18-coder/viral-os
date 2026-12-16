/**
 * The CEO's cinematic avatar in a real browser:
 *   1. silent: the mouth stays shut, yet the avatar keeps moving (sway, pose changes), and the waves lie flat;
 *   2. voice playing: the mouth opens with the voice and the waves rise;
 *   3. voice stops: the mouth closes again;
 *   4. lip sync with real audio: syllable-like bursts played through the Ultron playback path; the mouth
 *      must follow the sound heard at the speakers (best match within ±60 ms; real mouths lead slightly).
 * Run: npm run test:e2e:avatar
 */
import { chromium } from "playwright-core";
import { build } from "esbuild";
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "../..");
const bundle = await build({
  entryPoints: [path.join(repo, "tests/e2e/avatar/harness.tsx")],
  bundle: true, write: false, format: "iife", jsx: "automatic",
  tsconfig: path.join(repo, "tsconfig.json"),
  define: { "process.env.NODE_ENV": '"production"' }, logLevel: "warning",
});
const css = `html,body{margin:0;background:#000}.relative{position:relative}.absolute{position:absolute}.inset-0{inset:0}.flex{display:flex}.items-center{align-items:center}.justify-center{justify-content:center}.min-w-0{min-width:0}.flex-1{flex:1 1 0%}.shrink-0{flex-shrink:0}.size-full{width:100%;height:100%}.w-full{width:100%}.h-\\[38vh\\]{height:38vh}.aspect-\\[4\\/3\\]{aspect-ratio:4/3}.h-\\[min\\(80vh\\,72vw\\)\\]{height:min(80vh,72vw)}.grid{display:grid}.place-items-center{place-items:center}`;
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`;
const server = http.createServer((req, res) => {
  const url = (req.url ?? "/").split("?")[0];
  if (url === "/") return res.end(html);
  if (url === "/app.js") return res.end(bundle.outputFiles[0].text);
  const file = path.join(repo, "public", url);
  if (url.startsWith("/ceo-avatar/") && existsSync(file)) return res.end(readFileSync(file));
  res.statusCode = 404;
  res.end();
}).listen(0);
const port = server.address().port;

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage({ viewport: { width: 1400, height: 760 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(`http://localhost:${port}/`);
await page.waitForFunction(() => !document.body.textContent.includes("Waking up"), null, { timeout: 15000 });
await page.waitForTimeout(3000); // let the remaining sheets load

let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "✓" : "✗"} ${msg}`);
  if (!ok) failures++;
};

const measure = (ms) =>
  page.evaluate(async (ms) => {
    const [left, face] = document.querySelectorAll("canvas");
    const fctx = face.getContext("2d", { willReadFrequently: true });
    const lctx = left.getContext("2d", { willReadFrequently: true });
    const mouth = () => {
      // Mouth gap below the nose (frame coordinates scaled to the canvas): share of dark pixels.
      const w = face.width, h = face.height;
      const d = fctx.getImageData(Math.round(w * 0.42), Math.round(h * 0.66), Math.round(w * 0.15), Math.round(h * 0.05)).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) if ((d[i] + d[i + 1] + d[i + 2]) / 3 < 38) dark++;
      return dark / (d.length / 4);
    };
    const waveHeight = () => {
      // Tallest lit column of the left waves, as a share of the canvas height.
      const w = left.width, h = left.height;
      const d = lctx.getImageData(0, 0, w, h).data;
      let top = h;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x += 3) if (d[(y * w + x) * 4 + 3] > 140) { top = Math.min(top, y); break; }
      return Math.max(0, (h / 2 - top) * 2) / h;
    };
    const snap = () => fctx.getImageData(0, 0, face.width, face.height).data;
    const first = snap();
    const m = [], wv = [];
    const end = performance.now() + ms;
    while (performance.now() < end) {
      m.push(mouth());
      wv.push(waveHeight());
      await new Promise((r) => setTimeout(r, 60));
    }
    const lastFrame = snap();
    let moved = 0;
    for (let i = 0; i < first.length; i += 16) moved += Math.abs(first[i] - lastFrame[i]);
    const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    return { mouth: avg(m), mouthMax: Math.max(...m), mouthMin: Math.min(...m), wave: Math.max(...wv), moved: moved / (first.length / 16) };
  }, ms);

// 1. Silent
const silent = await measure(6000);
check(silent.mouthMax - silent.mouthMin < 0.1, `silent: lips don't move (mouth range ${(silent.mouthMax - silent.mouthMin).toFixed(3)})`);
check(silent.moved > 1.5, `silent: the avatar still moves (avg pixel change ${silent.moved.toFixed(2)})`);
check(silent.wave < 0.12, `silent: waves stay flat (height ${silent.wave.toFixed(2)})`);

// 2. Voice playing (loud)
await page.evaluate(() => {
  window.__realLevel = window.voiceBus.level;
  window.voiceBus.level = () => 1;
  window.voiceBus.startSimulated();
});
await page.waitForTimeout(300);
const talking = await measure(2000);
check(talking.mouth > silent.mouth + 0.06, `speaking: the mouth opens with the voice (${silent.mouth.toFixed(3)} → ${talking.mouth.toFixed(3)})`);
check(talking.wave > 0.3, `speaking: waves rise with the voice (height ${talking.wave.toFixed(2)})`);

// 3. Voice stops
await page.evaluate(() => window.voiceBus.stop());
await page.waitForTimeout(700);
const after = await measure(2500);
check(after.mouth < talking.mouth - 0.06 && after.mouthMax - after.mouthMin < 0.1, `after speaking: the mouth closes and stays shut (${after.mouth.toFixed(3)})`);
check(after.wave < 0.12, `after speaking: waves settle (height ${after.wave.toFixed(2)})`);

// 4. Real audio: bursts like syllables (on 90–260 ms, off 70–220 ms) through playUltronSamples.
await page.evaluate(() => {
  window.voiceBus.level = window.__realLevel; // back to the real implementation
});
const sync = await page.evaluate(async () => {
  const sr = 24000;
  const segs = [];
  let t = 0.25;
  const rnd = (() => { let x = 7; return () => ((x = (x * 16807) % 2147483647) / 2147483647); })();
  while (t < 5) { const on = 0.09 + rnd() * 0.17, off = 0.07 + rnd() * 0.15; segs.push([t, t + on]); t += on + off; }
  const x = new Float32Array(Math.ceil(sr * 5.3));
  for (const [a, b] of segs) for (let i = Math.floor(a * sr); i < Math.floor(b * sr); i++) { const u = i / sr; x[i] = 0.5 * Math.sin(2 * Math.PI * 140 * u) + 0.25 * Math.sin(2 * Math.PI * 420 * u) + 0.15 * Math.sin(2 * Math.PI * 900 * u); }
  const face = document.querySelectorAll("canvas")[1];
  const fctx = face.getContext("2d", { willReadFrequently: true });
  const mouthDark = () => {
    const w = face.width, h = face.height, s = (h / 450) * 1.03, dh = 450 * s;
    const cx = w / 2 + (290 - 300) * s, cy = h - dh * 0.985 + 322 * s;
    const d = fctx.getImageData(Math.round(cx - 48 * s), Math.round(cy - 9 * s), Math.round(96 * s), Math.round(18 * s)).data;
    let k = 0; for (let i = 0; i < d.length; i += 4) if ((d[i] + d[i + 1] + d[i + 2]) / 3 < 40) k++;
    return k / (d.length / 4);
  };
  // Capture the audio clock the playback hands to the avatar.
  const bus = window.voiceBus;
  const attach = bus.attach;
  let clock = null;
  bus.attach = (a, env) => ((clock = env), attach.call(bus, a, env));
  const p = await window.playUltronSamples(x, sr, 1);
  bus.attach = attach;
  // Each drawn frame: the audio time being heard at the speakers then, and how open the mouth is.
  const samples = [];
  let done = false;
  const tick = (now) => {
    const { ctx, start } = clock;
    const ts = ctx.getOutputTimestamp();
    const heard = ts.performanceTime > 0 ? ts.contextTime + (now - ts.performanceTime) / 1000 : ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
    samples.push([(heard - start) * 1000, mouthDark()]);
    if (!done) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  await p.done;
  done = true;
  return { segs, samples, state: "ok" };
});
{
  const { segs, samples } = sync;
  // Positive lag = the mouth trails the sound; negative = it moves just before it (as real mouths do).
  const onAt = (sec) => segs.some(([a, b]) => sec >= a && sec < b) ? 1 : 0;
  const ys = samples.map((s) => s[1]);
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let best = { corr: -1, lagMs: 0 };
  // Playback starts ~50 ms after the call plus output latency; scan the alignment between drawn frames and the bursts.
  for (let lag = -250; lag <= 250; lag += 5) {
    const xs = samples.map((s) => onAt((s[0] - lag) / 1000));
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    let c = 0, vx = 0, vy = 0;
    for (let i = 0; i < xs.length; i++) { c += (xs[i] - mx) * (ys[i] - my); vx += (xs[i] - mx) ** 2; vy += (ys[i] - my) ** 2; }
    const corr = c / Math.sqrt(vx * vy || 1);
    if (corr > best.corr) best = { corr, lagMs: lag };
  }
  console.log(`  (mouth vs. sound: best correlation ${best.corr.toFixed(2)} at ${best.lagMs} ms, ${samples.length} frames)`);
  check(best.corr > 0.6, `real audio: the mouth opens on each sound and closes in each gap (correlation ${best.corr.toFixed(2)})`);
  check(Math.abs(best.lagMs) <= 60, `real audio: the mouth keeps time with the sound heard (${best.lagMs > 0 ? "+" : ""}${best.lagMs} ms; within ±60 ms)`);
}

check(errors.length === 0, `no page errors${errors.length ? ": " + [...new Set(errors)].join("; ") : ""}`);
await browser.close();
server.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nAll avatar checks passed");
process.exit(failures ? 1 : 0);
