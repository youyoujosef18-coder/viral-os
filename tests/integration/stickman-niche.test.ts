/**
 * Niche 1 · Stickman videos: the AI director reads the connected module's rules for the chosen style,
 * plans are stored per user, the finished video is attached from the media library, and Claude Code gets a brief.
 */
import { afterEach, describe, expect, it } from "vitest";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { saveUpload } from "@/lib/services/media";
import { claudeCodeBrief, createStickmanProject, deleteStickmanProject, getStickmanProject, listStickmanProjects, styleKnowledge, updateStickmanProject } from "@/lib/services/stickman";
import { STICKMAN_DOCS, STICKMAN_MODULE } from "@/lib/niches/stickman/module.generated";
import { STICKMAN_STYLES, stickmanStyle } from "@/lib/niches/stickman/styles";
import { createUser } from "../helpers";

afterEach(() => setAIProviderForTests(null));

const PLAN = {
  title: "Why sleeping in makes you tired",
  hook: "You slept 10 hours. So why are you exhausted?",
  coreMessage: "A shifted body clock, not too little sleep.",
  styleNotes: "Pure white canvas, black line stick figure.",
  palette: [{ color: "electric blue", meaning: "the body clock" }],
  cast: [{ name: "Stick Figure A", description: "hollow circular head, no face" }],
  narration: { language: "English", voiceProfile: "calm narrator", script: "You slept ten hours." },
  sound: { music: "soft pulse", sfx: "alarm ring", ambience: "" },
  segments: [
    { start: 0, end: 6, beat: "Hook", visual: "Figure wakes under a huge clock", narration: "You slept ten hours.", onScreenText: "", sound: "alarm", prompt: "Create one 6-second vertical 9:16 clip. STYLE: … TIMED SEQUENCE: … AUDIO: … CONSTRAINTS: …" },
    { start: 6, end: 15, beat: "Reveal", visual: "The clock's hands drift", narration: "", onScreenText: "Body clock", sound: "", prompt: "STYLE: … TIMED SEQUENCE: …" },
  ],
  titleOptions: ["Sleeping in makes you tired"],
  caption: "The weekend lie-in trap",
  hashtags: ["#sleep", "bodyclock", "circadianrhythm", "sleeptips", "health", "extra"],
  checks: ["Choose a voice service"],
};

describe("stickman module connection", () => {
  it("has the module's 20 styles, their thumbnails and the rules each one reads", () => {
    expect(STICKMAN_STYLES).toHaveLength(20);
    expect(STICKMAN_MODULE.repo).toBe("https://github.com/doorlessai/stickman-video-director");
    expect(STICKMAN_MODULE.commit).toMatch(/^[0-9a-f]{40}$/);
    for (const s of STICKMAN_STYLES) for (const d of s.docs) expect(STICKMAN_DOCS[d], `${s.id} → ${d}`).toBeTruthy();
    expect(STICKMAN_DOCS.skill).toMatch(/name: directing-stickman-videos/);
    // Model-engine styles also get the director's proposal contract; the context stays bounded.
    const a1 = styleKnowledge(stickmanStyle("A1")!);
    expect(a1).toMatch(/module reference: a1prompts/);
    expect(a1.length).toBeLessThan(50_000);
    expect(styleKnowledge(stickmanStyle("B9")!)).toMatch(/module reference: b9/);
  });
});

describe("stickman projects", () => {
  it("plans with the style's own rules, keeps 5 clean hashtags, and is private to its owner", async () => {
    const calls: GenerateParams[] = [];
    setAIProviderForTests({ name: "mock", model: "m1", generateText: async (p) => { calls.push(p); return JSON.stringify(PLAN); } });
    const user = await createUser();
    const other = await createUser();
    const p = await createStickmanProject(user.id, { brief: "Why you feel tired after sleeping in", style: "A1", ratio: "9:16", durationSeconds: 15 });
    expect(p.engine).toBe("A");
    expect(p.status).toBe("planned");
    expect(p.moduleCommit).toBe(STICKMAN_MODULE.commit);
    expect(p.plan.hashtags).toEqual(["sleep", "bodyclock", "circadianrhythm", "sleeptips", "health"]);
    expect(calls[0].system).toMatch(/A1 · Classic Black & White/);
    expect(calls[0].system).toMatch(/MODEL ENGINE/);
    expect(calls[0].system).toMatch(/module reference: a1prompts/);
    expect(calls[0].prompt).toMatch(/Aspect ratio: 9:16/);
    expect(p.claudeCodeBrief).toMatch(/Use the directing-stickman-videos skill\. Style A1 · Classic Black & White, 9:16/);
    expect(p.claudeCodeBrief).toMatch(/1\. \[0-6s\] Hook/);

    expect((await listStickmanProjects(user.id)).map((x) => x.id)).toEqual([p.id]);
    expect(await listStickmanProjects(other.id)).toEqual([]);
    await expect(getStickmanProject(other.id, p.id)).rejects.toThrow(/not found/i);
    await expect(deleteStickmanProject(other.id, p.id)).rejects.toThrow(/not found/i);
  });

  it("Code Engine styles get a render brief; attaching the finished video marks it ready", async () => {
    setAIProviderForTests({ name: "mock", model: "m1", generateText: async () => JSON.stringify(PLAN) });
    const user = await createUser();
    const other = await createUser();
    const p = await createStickmanProject(user.id, { brief: "Phone habits at night", style: "B10", ratio: "16:9", durationSeconds: 15, narration: "none" });
    expect(p.engine).toBe("B");
    expect(p.claudeCodeBrief).toMatch(/mode B \(Code Engine \/ Autopilot\)/);
    expect(p.claudeCodeBrief).toMatch(/projects\/why-sleeping-in-makes-you-tired/);

    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(2048, 1)]);
    const theirs = await saveUpload(other.id, { name: "x.mp4", type: "video/mp4", buffer: mp4 });
    await expect(updateStickmanProject(user.id, p.id, { mediaAssetId: theirs.id })).rejects.toThrow(/not found/i);
    const mine = await saveUpload(user.id, { name: "film.mp4", type: "video/mp4", buffer: mp4 });
    const ready = await updateStickmanProject(user.id, p.id, { mediaAssetId: mine.id });
    expect(ready.status).toBe("ready");
    expect(ready.mediaAssetId).toBe(mine.id);
    expect((await updateStickmanProject(user.id, p.id, { status: "published" })).status).toBe("published");
    expect(await deleteStickmanProject(user.id, p.id)).toEqual({ ok: true });
  });

  it("rejects an unknown style before spending an AI call", async () => {
    let called = false;
    setAIProviderForTests({ name: "mock", model: "m1", generateText: async () => { called = true; return "{}"; } });
    const user = await createUser();
    await expect(createStickmanProject(user.id, { brief: "x topic", style: "C1" })).rejects.toThrow();
    expect(called).toBe(false);
  });

  it("brief lists narration only when there is some", () => {
    const b = claudeCodeBrief({ title: "T", style: "B9", ratio: "9:16", durationSeconds: 20, language: "French", plan: { ...PLAN, narration: { language: "French", voiceProfile: "", script: "" } } as never });
    expect(b).toMatch(/No narration\./);
    expect(b).toMatch(/B9 · Whiteboard Animation/);
  });
});
