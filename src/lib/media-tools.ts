import os from "node:os";
import path from "node:path";

// Loaded at runtime rather than imported: the bundler's file tracer can't tell which files these calls
// touch and would otherwise copy the entire project into every server function. The binaries it does
// need are listed explicitly in next.config.ts (outputFileTracingIncludes).
const fs = (process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule("node:fs") as typeof import("node:fs");
const { accessSync, chmodSync, constants, copyFileSync, existsSync, renameSync, statSync } = fs;

/**
 * Where to find ffmpeg and ffprobe.
 *
 * 1. FFMPEG_PATH / FFPROBE_PATH when set.
 * 2. On Vercel: the static Linux builds bundled from @ffmpeg-installer / @ffprobe-installer (next.config.ts
 *    adds them to the routes that need them). Vercel's npm skips those packages' install step, so a binary
 *    can arrive without its executable bit; the deployment is read-only, so an executable copy is made in /tmp.
 * 3. Otherwise the system's ffmpeg/ffprobe (the worker image installs them with apt).
 */
const BUNDLED = {
  ffmpeg: "node_modules/@ffmpeg-installer/linux-x64/ffmpeg",
  ffprobe: "node_modules/@ffprobe-installer/linux-x64/ffprobe",
} as const;

type Tool = keyof typeof BUNDLED;
const resolved = new Map<Tool, string | null>();

export function bundledBinary(tool: Tool, opts: { onVercel?: boolean; root?: string; tmp?: string } = {}): string | null {
  const onVercel = opts.onVercel ?? (!!process.env.VERCEL && process.platform === "linux" && process.arch === "x64");
  if (!onVercel) return null;
  const cacheable = !opts.root && !opts.tmp;
  if (cacheable && resolved.has(tool)) return resolved.get(tool)!;
  let result: string | null = null;
  const root = opts.root ?? process.cwd();
  const src = `${root}/${BUNDLED[tool]}`;
  if (existsSync(src)) {
    try {
      accessSync(src, constants.X_OK);
      result = src;
    } catch {
      const dest = path.join(opts.tmp ?? os.tmpdir(), `viral-os-${tool}`);
      if (!existsSync(dest) || statSync(dest).size !== statSync(src).size) {
        const partial = `${dest}.${process.pid}.${Date.now()}`;
        copyFileSync(src, partial);
        chmodSync(partial, 0o755);
        renameSync(partial, dest); // atomic, so concurrent requests never run a half-copied file
      }
      chmodSync(dest, 0o755);
      result = dest;
    }
  }
  if (cacheable) resolved.set(tool, result);
  return result;
}

export const ffmpegPath = () => process.env.FFMPEG_PATH || bundledBinary("ffmpeg") || "ffmpeg";
export const ffprobePath = () => process.env.FFPROBE_PATH || bundledBinary("ffprobe") || "ffprobe";
