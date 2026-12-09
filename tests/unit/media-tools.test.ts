import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bundledBinary } from "@/lib/media-tools";

// The real static binaries, installed with install scripts disabled like Vercel's npm does.
const ROOT = process.env.FFMPEG_BUNDLE_ROOT ?? "/tmp/fftest";
const haveBinaries = existsSync(path.join(ROOT, "node_modules/@ffprobe-installer/linux-x64/ffprobe"));

describe("bundled ffmpeg/ffprobe on Vercel", () => {
  it("is not used off Vercel", () => {
    expect(bundledBinary("ffmpeg", { onVercel: false, root: ROOT })).toBeNull();
  });

  it("returns null when the bundle isn't there", () => {
    expect(bundledBinary("ffprobe", { onVercel: true, root: mkdtempSync(path.join(os.tmpdir(), "empty-")) })).toBeNull();
  });

  it.skipIf(!haveBinaries)("makes a runnable copy of a binary that arrived without its executable bit", () => {
    const src = path.join(ROOT, "node_modules/@ffprobe-installer/linux-x64/ffprobe");
    expect(statSync(src).mode & 0o111).toBe(0); // exactly what Vercel ships
    const tmp = mkdtempSync(path.join(os.tmpdir(), "fftools-"));
    const probe = bundledBinary("ffprobe", { onVercel: true, root: ROOT, tmp })!;
    expect(probe).toBe(path.join(tmp, "viral-os-ffprobe"));
    expect(execFileSync(probe, ["-version"]).toString()).toMatch(/^ffprobe version/);
    // a second call reuses the copy
    expect(bundledBinary("ffprobe", { onVercel: true, root: ROOT, tmp })).toBe(probe);
  });

  it.skipIf(!haveBinaries)("uses an executable binary in place, and it can measure a real video", () => {
    const ffmpeg = bundledBinary("ffmpeg", { onVercel: true, root: ROOT })!;
    expect(ffmpeg).toBe(path.join(ROOT, "node_modules/@ffmpeg-installer/linux-x64/ffmpeg"));
    const tmp = mkdtempSync(path.join(os.tmpdir(), "fftools-"));
    const probe = bundledBinary("ffprobe", { onVercel: true, root: ROOT, tmp })!;
    const out = path.join(tmp, "t.mp4");
    execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=25", "-pix_fmt", "yuv420p", out]);
    const info = JSON.parse(execFileSync(probe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", out]).toString());
    expect(Number(info.format.duration)).toBeCloseTo(2, 0);
    expect(info.streams[0].width).toBe(320);
  });
});
