/**
 * Clip Studio build: processing without a worker, cancellation, manual timestamps, selection modes,
 * caption templates, dashboard, URL import (SSRF-guarded), ZIP export and the engine adapters.
 * Real Postgres + RLS, real storage, real ffprobe/ffmpeg on real videos (run `npm run fixtures:fetch`).
 * Only outside services (AI, the network for imports, an OpenShorts instance) are test doubles.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { unzipSync } from "fflate";
import { schema, serviceDb } from "@/lib/db/client";
import { saveUpload } from "@/lib/services/media";
import { cancelClipJob, createClipJob, getClipJob, processClipWork, retryClipJob } from "@/lib/services/clipping";
import { clipStudioStats, importVideoFromUrl, zipJobClips } from "@/lib/services/clip-studio";
import { assColor, buildAss } from "@/lib/clipping/render";
import { renderSettingsSchema } from "@/lib/clipping/settings";
import { isPrivateAddress, setResolverForTests, setSafeFetchForTests } from "@/lib/net/safe-fetch";
import { listEngines, getEngine, engineFor } from "@/lib/clipping/engines";
import { handleOpenShortsWebhook, signOpenShorts } from "@/lib/clipping/engines/openshorts";
import { setFetchForTests } from "@/lib/providers/http";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { resetEnvCache } from "@/lib/env";
import { createUser } from "../helpers";

const BBB = path.join(process.cwd(), "tests/fixtures/real/bbb.mp4");
const haveVideo = existsSync(BBB);

afterEach(() => {
  setAIProviderForTests(null);
  setResolverForTests(null);
  setSafeFetchForTests(null);
  setFetchForTests(null);
});

const upload = (userId: string) => saveUpload(userId, { name: "bbb.mp4", type: "video/mp4", buffer: readFileSync(BBB) });

describe("caption templates", () => {
  it("convert colours to ASS and place captions where asked", () => {
    expect(assColor("#FFE500")).toBe("&H0000E5FF");
    expect(assColor("#112233")).toBe("&H00332211");
    const segs = [{ start: 0, end: 2, text: "one two three" }];
    const top = buildAss(segs, 720, 1280, { style: "bold", uppercase: false, position: "top", font: "Anton" });
    expect(top).toMatch(/Style: Cap,Anton,\d+,.*,8,\d+,\d+,\d+,1/); // alignment 8 = top centre
    const mid = buildAss(segs, 720, 1280, { style: "boxed", uppercase: false, position: "middle" });
    expect(mid).toMatch(/,3,\d+,0,5,/); // opaque box, middle
  });

  it("time karaoke words inside each caption group and keep the old call shape working", () => {
    const ass = buildAss([{ start: 1, end: 3, text: "go big now" }], 720, 1280, { style: "karaoke", uppercase: true, textColor: "#FFFFFF", accentColor: "#22D3EE" });
    const line = ass.split("\n").find((l) => l.startsWith("Dialogue"))!;
    const ks = [...line.matchAll(/\\kf(\d+)/g)].map((m) => Number(m[1]));
    expect(ks).toHaveLength(3);
    expect(ks.reduce((a, b) => a + b, 0)).toBe(200); // 2 s = 200 cs, split across the words
    expect(line).toContain("GO");
    expect(ass).toContain("&H00EED322"); // accent lights the words
    expect(buildAss([{ start: 0, end: 1, text: "hi" }], 720, 1280, "minimal", false)).toContain("Dialogue");
  });

  it("default to the previous look for old clips", () => {
    expect(renderSettingsSchema.parse({ aspect: "1:1" })).toMatchObject({ aspect: "1:1", mode: "balanced", fps: 30, captionStyle: "bold", font: "DejaVu Sans", position: "bottom" });
  });
});

describe("SSRF guard", () => {
  it("knows private, loopback, link-local and metadata addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "142.250.72.14", "2606:4700:4700::1111"]) expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe("importing a video from a link", () => {
  it("refuses platform pages, private addresses and non-video files, and imports a real video", async () => {
    const user = await createUser();
    await expect(importVideoFromUrl(user.id, "https://www.youtube.com/watch?v=abc")).rejects.toThrow(/YouTube link/);
    await expect(importVideoFromUrl(user.id, "https://www.tiktok.com/@a/video/1")).rejects.toThrow(/can't be downloaded/);
    await expect(importVideoFromUrl(user.id, "http://cdn.example.com/a.mp4")).rejects.toThrow(/https/);
    setResolverForTests(async (host) => (host === "evil.example.com" ? ["169.254.169.254"] : ["93.184.216.34"]));
    await expect(importVideoFromUrl(user.id, "https://evil.example.com/a.mp4")).rejects.toThrow(/private network/);
    // A redirect to a private address is caught too.
    setSafeFetchForTests(async (u) => (String(u).includes("hop") ? new Response(null, { status: 302, headers: { location: "https://evil.example.com/x.mp4" } }) : new Response("nope")));
    await expect(importVideoFromUrl(user.id, "https://cdn.example.com/hop.mp4")).rejects.toThrow(/private network/);
    setSafeFetchForTests(async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }));
    await expect(importVideoFromUrl(user.id, "https://cdn.example.com/page")).rejects.toThrow(/isn't a video file/);
    if (!haveVideo) return;
    const bytes = readFileSync(BBB);
    setSafeFetchForTests(async () => new Response(bytes, { headers: { "content-type": "video/mp4", "content-length": String(bytes.length), "content-disposition": 'attachment; filename="launch teaser.mp4"' } }));
    const asset = await importVideoFromUrl(user.id, "https://cdn.example.com/dl?id=7");
    expect(asset).toMatchObject({ kind: "video", mimeType: "video/mp4", sizeBytes: bytes.length, folder: "Imported" });
    expect(asset.filename).toMatch(/launch.teaser\.mp4/);
    expect(asset.durationSeconds).toBeGreaterThan(10);
  });
});

describe.skipIf(!haveVideo)("processing without a worker", () => {
  it("analyzes, then renders in later steps, finishes the job, exports a ZIP and counts it on the dashboard", async () => {
    const user = await createUser();
    const src = await upload(user.id);
    const job = await createClipJob(user.id, { assetId: src.id, transcriptMode: "none", minSeconds: 6, maxSeconds: 10, count: 2, autoRender: true, render: { mode: "fast", captionStyle: "karaoke", font: "Anton" } });
    // A budget too small to render: analysis runs, the clips wait for the next step.
    const first = await processClipWork({ userId: user.id, budgetMs: 1 });
    expect(first.jobs).toBe(1);
    let d = await getClipJob(user.id, job.id);
    expect(d.status).toBe("rendering");
    expect(d.clips.every((c) => c.status === "queued")).toBe(true);
    expect(first.pending).toBe(2);
    // The next step renders them and completes the job.
    const second = await processClipWork({ userId: user.id, budgetMs: 600_000 });
    expect(second).toMatchObject({ renders: 2, pending: 0 });
    d = await getClipJob(user.id, job.id);
    expect(d.status).toBe("completed");
    expect(d.progress).toBe(100);
    expect(d.clips.every((c) => c.status === "ready" && c.assetId)).toBe(true);
    const notes = await serviceDb().select().from(schema.notifications).where(eq(schema.notifications.userId, user.id));
    expect(notes.some((n) => /2 clips ready/.test(n.title))).toBe(true);

    const { zip, filename, count } = await zipJobClips(user.id, job.id);
    expect(count).toBe(2);
    expect(filename).toBe("bbb-clips.zip");
    const files = Object.keys(unzipSync(zip));
    expect(files.filter((f) => f.endsWith(".mp4"))).toHaveLength(2);
    expect(files.filter((f) => f.endsWith(".jpg"))).toHaveLength(2);
    expect(files.filter((f) => f.endsWith(".txt"))).toHaveLength(2);

    const stats = await clipStudioStats(user.id);
    expect(stats).toMatchObject({ videosProcessed: 1, clipsGenerated: 2, clipsRendered: 2, jobsCompleted: 1, jobsProcessing: 0, jobsFailed: 0 });
    expect(stats.clipStorageBytes).toBeGreaterThan(0);
    expect(stats.recent.some((r) => /ZIP/.test(r.summary))).toBe(true);
    // Another user sees none of it.
    const other = await createUser();
    expect(await clipStudioStats(other.id)).toMatchObject({ clipsGenerated: 0, videosProcessed: 0 });
    await expect(zipJobClips(other.id, job.id)).rejects.toMatchObject({ status: 404 });
  }, 240_000);

  it("cuts clips exactly at manual timestamps, with a measured score", async () => {
    const user = await createUser();
    const src = await upload(user.id);
    const job = await createClipJob(user.id, { assetId: src.id, transcriptMode: "none", focus: "manual", manualRanges: [{ start: 2, end: 8.5 }, { start: 20, end: 26 }], count: 2, autoRender: false });
    await processClipWork({ userId: user.id, budgetMs: 1 });
    const d = await getClipJob(user.id, job.id);
    expect(d.status).toBe("completed");
    expect(d.clips.map((c) => [c.startSec, c.endSec])).toEqual([[2, 8.5], [20, 26]]);
    expect(d.clips.every((c) => c.status === "candidate" && Object.keys(c.scoreBreakdown).length > 0)).toBe(true);
    await expect(createClipJob(user.id, { assetId: src.id, focus: "manual", manualRanges: [] })).rejects.toThrow(/start and end/);
    await expect(createClipJob(user.id, { assetId: src.id, focus: "manual", manualRanges: [{ start: 0, end: 400 }] })).rejects.toThrow(/3 minutes/);
  }, 120_000);

  it("passes the selection mode to the AI ranking", async () => {
    const user = await createUser();
    const src = await upload(user.id);
    const prompts: GenerateParams[] = [];
    setAIProviderForTests({ name: "mock", model: "m", generateText: async (p) => (prompts.push(p), JSON.stringify({ clips: [{ index: 0, score: 80, title: "Funny bit", hook: "h", caption: "c", hashtags: ["fun"], reason: "Lands without context." }] })) });
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nA bunny wakes up and stretches slowly.\n\n00:00:05.000 --> 00:00:10.000\nThen three rodents start to cause trouble.\n\n00:00:10.000 --> 00:00:15.000\nHe decides it is time for revenge.\n";
    await createClipJob(user.id, { assetId: src.id, transcriptMode: "captions", captionsText: vtt, focus: "funny", minSeconds: 5, maxSeconds: 12, count: 1, autoRender: false });
    await processClipWork({ userId: user.id, budgetMs: 1 });
    expect(prompts[0].system).toMatch(/funny moments/);
  }, 120_000);

  it("cancels a job, skips it, and can retry it", async () => {
    const user = await createUser();
    const src = await upload(user.id);
    const job = await createClipJob(user.id, { assetId: src.id, transcriptMode: "none", minSeconds: 6, maxSeconds: 10, count: 1, autoRender: false });
    const cancelled = await cancelClipJob(user.id, job.id);
    expect(cancelled.status).toBe("cancelled");
    await expect(cancelClipJob(user.id, job.id)).rejects.toMatchObject({ status: 409 });
    expect((await processClipWork({ userId: user.id, budgetMs: 1 })).jobs).toBe(0);
    await retryClipJob(user.id, job.id);
    expect((await processClipWork({ userId: user.id, budgetMs: 1 })).jobs).toBe(1);
    expect((await getClipJob(user.id, job.id)).status).toBe("completed");
  }, 120_000);
});

describe("clipping engines", () => {
  it("list the built-in engines as ready and OpenShorts as needing setup", async () => {
    const engines = await listEngines(false);
    expect(engines.map((e) => e.id)).toEqual(["native", "youtube", "openshorts"]);
    expect(engines.find((e) => e.id === "native")).toMatchObject({ kind: "builtin", ready: true });
    expect(engines.find((e) => e.id === "openshorts")).toMatchObject({ kind: "external", ready: false, note: expect.stringMatching(/OPENSHORTS_URL/) });
    expect(engineFor({ source: "youtube" }).id).toBe("youtube");
    expect(engineFor({ assetId: "x" }).id).toBe("native");
    expect(() => getEngine("nope")).toThrow(/Unknown clipping engine/);
    for (const e of engines) expect(Object.keys(getEngine(e.id))).toEqual(expect.arrayContaining(["validateInput", "initialize", "createJob", "getJobStatus", "getResults", "cancelJob", "healthCheck"]));
  });

  it.skipIf(!haveVideo)("send a video to OpenShorts and import the clips from its signed webhook", async () => {
    const prev = { url: process.env.OPENSHORTS_URL, key: process.env.OPENSHORTS_API_KEY };
    process.env.OPENSHORTS_URL = "https://openshorts.example.com";
    process.env.OPENSHORTS_API_KEY = "osk_test";
    resetEnvCache();
    try {
      const user = await createUser();
      const src = await upload(user.id);
      const sent: { url: string; body: Record<string, string>; auth: string | null }[] = [];
      setFetchForTests(async (u, init) => {
        const url = String(u);
        if (url.endsWith("/openapi.json")) return new Response(JSON.stringify({ paths: { "/api/process": {} } }));
        if (url.endsWith("/api/process")) {
          sent.push({ url, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("authorization") });
          return new Response(JSON.stringify({ job_id: "os-42" }), { status: 202 });
        }
        throw new Error(`unexpected ${url}`);
      });
      expect((await listEngines(true)).find((e) => e.id === "openshorts")).toMatchObject({ ready: true, health: { ok: true } });
      const job = await createClipJob(user.id, { engine: "openshorts", assetId: src.id });
      expect(job).toMatchObject({ engine: "openshorts", status: "analyzing" });
      expect("engineRef" in job).toBe(false); // the webhook secret never reaches the browser
      expect(sent[0].auth).toBe("Bearer osk_test");
      expect(sent[0].body).toMatchObject({ acknowledged: true, webhook_url: expect.stringContaining(`/api/hooks/openshorts?job=${job.id}`) });
      expect(sent[0].body.url).toContain("/api/media/public/"); // a signed link to the user's own file

      const body = JSON.stringify({ event: "job.completed", job_id: "os-42", clips: [{ index: 0, title: "Bunny wakes up", download_url: "https://openshorts.example.com/files/1.mp4" }] });
      // Wrong signature: rejected, nothing imported.
      expect((await handleOpenShortsWebhook(job.id, body, "sha256=00")).status).toBe(401);
      const secret = String(((await serviceDb().select().from(schema.clipJobs).where(eq(schema.clipJobs.id, job.id)))[0].engineRef as { secret: string }).secret);
      setResolverForTests(async () => ["93.184.216.34"]);
      const clipBytes = readFileSync(BBB);
      setSafeFetchForTests(async () => new Response(clipBytes, { headers: { "content-type": "video/mp4" } }));
      const res = await handleOpenShortsWebhook(job.id, body, signOpenShorts(secret, body));
      expect(res).toMatchObject({ status: 200, message: "imported 1" });
      const d = await getClipJob(user.id, job.id);
      expect(d.status).toBe("completed");
      expect(d.clips).toHaveLength(1);
      expect(d.clips[0]).toMatchObject({ title: "Bunny wakes up", status: "ready", rank: 1 });
      expect(d.clips[0].endSec).toBeGreaterThan(10);
      // A repeated delivery is ignored.
      expect((await handleOpenShortsWebhook(job.id, body, signOpenShorts(secret, body))).message).toMatch(/ignored/);
    } finally {
      process.env.OPENSHORTS_URL = prev.url;
      process.env.OPENSHORTS_API_KEY = prev.key;
      if (!prev.url) delete process.env.OPENSHORTS_URL;
      if (!prev.key) delete process.env.OPENSHORTS_API_KEY;
      resetEnvCache();
    }
  }, 120_000);
});
