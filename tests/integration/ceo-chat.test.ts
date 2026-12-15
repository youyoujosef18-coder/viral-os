/**
 * Talking to the CEO (owner only): typed or spoken questions are answered from live team data; commands
 * become plans of checked CEO actions that run only after approval.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema, serviceDb } from "@/lib/db/client";
import { setAIProviderForTests, type GenerateParams } from "@/lib/providers/ai";
import { hireTeam } from "@/lib/services/team";
import { getCeoState } from "@/lib/services/ceo";
import { approveCeoPlan, ceoChat, clearCeoChat, dismissCeoPlan, listCeoMessages, type CeoPlanAction } from "@/lib/services/ceo-chat";
import { setSpeechTranscriberForTests, transcribeSpeech } from "@/lib/clipping/transcript";
import { createUser } from "../helpers";

afterEach(() => {
  setAIProviderForTests(null);
  setSpeechTranscriberForTests(null);
});

function scriptedAI(answers: (string | ((p: GenerateParams) => string))[]) {
  const calls: GenerateParams[] = [];
  setAIProviderForTests({
    name: "mock",
    model: "m1",
    generateText: async (p) => {
      calls.push(p);
      const a = answers.shift() ?? "{}";
      return typeof a === "function" ? a(p) : a;
    },
  });
  return calls;
}

async function setup() {
  const user = await createUser();
  await hireTeam(user.id, ["Publishing Manager", "Clip Producer"]);
  const members = await serviceDb().select().from(schema.agents).where(and(eq(schema.agents.userId, user.id), eq(schema.agents.team, true)));
  const pub = members.find((m) => m.name === "Publishing Manager")!;
  const clip = members.find((m) => m.name === "Clip Producer")!;
  await serviceDb().update(schema.agents).set({ xp: 450, level: 3 }).where(eq(schema.agents.id, pub.id));
  await serviceDb().insert(schema.agentRuns).values({ userId: user.id, agentId: clip.id, input: "t", output: "o", status: "succeeded", score: 4, approved: false, review: "Didn't rank the clips." });
  return { user, pub, clip };
}

describe("CEO chat", () => {
  it("answers questions from live team data without proposing anything", async () => {
    const { user, pub } = await setup();
    const calls = scriptedAI([JSON.stringify({ reply: "Publishing Manager leads at level 3.", actions: [] })]);
    const m = await ceoChat(user.id, { message: "Who's doing best?" });
    expect(m).toMatchObject({ role: "assistant", content: "Publishing Manager leads at level 3.", plan: null, planStatus: null, provider: "mock/m1" });
    expect(calls[0].system).toMatch(/You are Claude, the CEO/);
    expect(calls[0].preferClaude).toBe(true);
    expect(calls[0].system).toMatch(/never show an id to the creator/);
    expect(calls[0].prompt).toContain(`id=${pub.id} | Publishing Manager`);
    expect(calls[0].prompt).toContain("level 3 Junior, 450 XP");
    expect(calls[0].prompt).toContain("Didn't rank the clips.");
    const all = await listCeoMessages(user.id);
    expect(all.map((x) => [x.role, x.via])).toEqual([["user", "text"], ["assistant", "text"]]);
  });

  it("keeps spoken replies short and remembers the message was spoken", async () => {
    const { user } = await setup();
    const calls = scriptedAI([JSON.stringify({ reply: "Tout va bien.", actions: [] })]);
    await ceoChat(user.id, { message: "Comment va l'équipe ?", voice: true });
    expect(calls[0].system).toMatch(/read aloud/);
    expect(calls[0].prompt).toContain("Creator (spoken): Comment va l'équipe ?");
    const [u] = await listCeoMessages(user.id);
    expect(u.via).toBe("voice");
  });

  it("checks a proposed plan: unknown members, no-op changes and too many runs become notes", async () => {
    const { user, pub, clip } = await setup();
    scriptedAI([
      JSON.stringify({
        reply: "I'll pause the clip producer, run publishing and set directives.",
        actions: [
          { type: "pause_member", agentId: clip.id },
          { type: "run_member", agentId: pub.id },
          { type: "run_member", agentId: "not-a-member" },
          { type: "resume_member", agentId: pub.id },
          { type: "apply_upgrades", agentId: null },
          { type: "set_directives", directives: "Grow TikTok in France first." },
        ],
      }),
    ]);
    const m = await ceoChat(user.id, { message: "pause clips, run publishing, focus on France" });
    const plan = m.plan as CeoPlanAction[];
    expect(plan.map((a) => a.type)).toEqual(["pause_member", "run_member", "set_directives"]);
    expect(plan[0]).toMatchObject({ agentName: "Clip Producer" });
    expect(m.planStatus).toBe("proposed");
    expect(m.content).toMatch(/couldn't find that team member/);
    expect(m.content).toMatch(/already active/);
    expect(m.content).toMatch(/no upgrades waiting/);
  });

  it("runs nothing until approved; approving carries out each step once", async () => {
    const { user, clip } = await setup();
    scriptedAI([JSON.stringify({ reply: "I'll pause the Clip Producer and set the directives.", actions: [{ type: "pause_member", agentId: clip.id }, { type: "set_directives", directives: "Post in French and Arabic." }] })]);
    const m = await ceoChat(user.id, { message: "pause clips" });
    const [before] = await serviceDb().select().from(schema.agents).where(eq(schema.agents.id, clip.id));
    expect(before.enabled).toBe(true);

    const done = await approveCeoPlan(user.id, m.id);
    expect(done.planStatus).toBe("done");
    expect((done.result as { ok: boolean }[]).every((r) => r.ok)).toBe(true);
    const [after] = await serviceDb().select().from(schema.agents).where(eq(schema.agents.id, clip.id));
    expect(after.enabled).toBe(false);
    expect((await getCeoState(user.id)).directives).toBe("Post in French and Arabic.");
    await expect(approveCeoPlan(user.id, m.id)).rejects.toMatchObject({ status: 409 });
  });

  it("can be dismissed, isn't visible to another account, and can be cleared", async () => {
    const { user, clip } = await setup();
    const other = await createUser();
    scriptedAI([JSON.stringify({ reply: "I'll pause it.", actions: [{ type: "pause_member", agentId: clip.id }] })]);
    const m = await ceoChat(user.id, { message: "pause clips" });
    await expect(approveCeoPlan(other.id, m.id)).rejects.toMatchObject({ status: 404 });
    expect((await dismissCeoPlan(user.id, m.id)).planStatus).toBe("dismissed");
    await expect(approveCeoPlan(user.id, m.id)).rejects.toMatchObject({ status: 409 });
    await clearCeoChat(user.id);
    expect(await listCeoMessages(user.id)).toEqual([]);
  });

  it("falls back to a plain answer when the model doesn't return the JSON shape", async () => {
    const { user } = await setup();
    scriptedAI(["not json", "not json either", "Here's the plain answer."]);
    const m = await ceoChat(user.id, { message: "status?" });
    expect(m.content).toBe("Here's the plain answer.");
    expect(m.plan).toBeNull();
  });
});

describe("voice", () => {
  it("transcribes a recording through the speech-to-text hook", async () => {
    setSpeechTranscriberForTests(async (audio, lang) => `heard ${audio.length} bytes in ${lang}`);
    await expect(transcribeSpeech(Buffer.alloc(2000), "voice.webm", "audio/webm", "fr")).resolves.toBe("heard 2000 bytes in fr");
  });
});

describe("owner only", () => {
  it("every CEO chat API route checks the owner on the server", () => {
    const dir = path.join(process.cwd(), "src/app/api/v1/ceo/chat");
    const files: string[] = [];
    const walk = (d: string) => readdirSync(d).forEach((f) => (statSync(path.join(d, f)).isDirectory() ? walk(path.join(d, f)) : f === "route.ts" && files.push(path.join(d, f))));
    walk(dir);
    expect(files.length).toBe(6);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src, f).toContain('from "@/lib/api/owner"');
      expect(src, f).not.toMatch(/\broute\(/);
      for (const verb of src.match(/export const (GET|POST|PATCH|PUT|DELETE)\s*=\s*\w+/g) ?? []) expect(verb, f).toMatch(/ownerRoute$/);
    }
  });
});

describe("Ultron voice", () => {
  it("asks Azure Speech for OpenUltron's voice (Christopher, -12Hz, -6%) and picks French and Arabic voices", async () => {
    const { setFetchForTests } = await import("@/lib/providers/http");
    const { resetEnvCache } = await import("@/lib/env");
    const { ultronSpeech, ultronVoiceFor, isUltronVoiceConfigured } = await import("@/lib/services/ceo-voice");
    const saved = { k: process.env.AZURE_SPEECH_KEY, r: process.env.AZURE_SPEECH_REGION };
    try {
      delete process.env.AZURE_SPEECH_KEY;
      delete process.env.AZURE_SPEECH_REGION;
      resetEnvCache();
      // No Azure key: Edge read-aloud, OpenUltron's own route, with the same voice.
      expect(isUltronVoiceConfigured()).toBe(true);
      const { setEdgeVoiceForTests } = await import("@/lib/services/ceo-voice");
      const edgeCalls: string[][] = [];
      setEdgeVoiceForTests(async (text, voice) => (edgeCalls.push([text, voice]), Buffer.alloc(900, 1)));
      await expect(ultronSpeech("Hello **team**")).resolves.toMatchObject({ voice: "en-US-ChristopherNeural", via: "edge" });
      expect(edgeCalls).toEqual([["Hello team", "en-US-ChristopherNeural"]]);
      setEdgeVoiceForTests(async () => {
        throw new Error("socket closed");
      });
      await expect(ultronSpeech("hello")).rejects.toMatchObject({ status: 502, code: "voice_failed" });
      setEdgeVoiceForTests(null);

      process.env.AZURE_SPEECH_KEY = "azure-test-key";
      process.env.AZURE_SPEECH_REGION = "West Europe";
      resetEnvCache();
      const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
      setFetchForTests(async (url, init) => {
        seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
        return new Response(new Uint8Array([0xff, 0xf3, 1, 2]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
      });
      const out = await ultronSpeech("**I am** the CEO <of> your team. https://x.test");
      expect(out).toMatchObject({ voice: "en-US-ChristopherNeural", via: "azure" });
      expect(out.audio.length).toBe(4);
      expect(seen[0].url).toBe("https://westeurope.tts.speech.microsoft.com/cognitiveservices/v1");
      expect(seen[0].headers["Ocp-Apim-Subscription-Key"]).toBe("azure-test-key");
      expect(seen[0].body).toContain('<voice name="en-US-ChristopherNeural"><prosody pitch="-12Hz" rate="-6%">I am the CEO &lt;of&gt; your team.</prosody>');
      expect(ultronVoiceFor("مرحبا بالفريق")).toBe("ar-DZ-IsmaelNeural");
      expect(ultronVoiceFor("Hello team", "fr-FR")).toBe("fr-FR-HenriNeural");
      expect(ultronVoiceFor("L'équipe est très forte pour vous")).toBe("fr-FR-HenriNeural");

      setFetchForTests(async () => new Response("denied", { status: 401 }));
      await expect(ultronSpeech("hi")).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/key or region is wrong/) });
    } finally {
      setFetchForTests(null);
      if (saved.k === undefined) delete process.env.AZURE_SPEECH_KEY; else process.env.AZURE_SPEECH_KEY = saved.k;
      if (saved.r === undefined) delete process.env.AZURE_SPEECH_REGION; else process.env.AZURE_SPEECH_REGION = saved.r;
      resetEnvCache();
    }
  });
});
