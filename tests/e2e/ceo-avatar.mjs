/**
 * The CEO's cinematic avatar in a real browser:
 *   1. silent: the mouth stays shut, yet the avatar keeps moving (sway, pose changes), and the waves lie flat;
 *   2. voice playing: the mouth opens with the voice and the waves rise;
 *   3. voice stops: the mouth closes again.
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

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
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
check(silent.mouthMax - silent.mouthMin < 0.08, `silent: lips don't move (mouth range ${(silent.mouthMax - silent.mouthMin).toFixed(3)})`);
check(silent.moved > 1.5, `silent: the avatar still moves (avg pixel change ${silent.moved.toFixed(2)})`);
check(silent.wave < 0.12, `silent: waves stay flat (height ${silent.wave.toFixed(2)})`);

// 2. Voice playing (loud)
await page.evaluate(() => {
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
check(after.mouth < talking.mouth - 0.06 && after.mouthMax - after.mouthMin < 0.08, `after speaking: the mouth closes and stays shut (${after.mouth.toFixed(3)})`);
check(after.wave < 0.12, `after speaking: waves settle (height ${after.wave.toFixed(2)})`);

check(errors.length === 0, `no page errors${errors.length ? ": " + errors.join("; ") : ""}`);
await browser.close();
server.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nAll avatar checks passed");
process.exit(failures ? 1 : 0);
