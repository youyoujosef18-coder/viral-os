#!/usr/bin/env node
/**
 * VIRAL OS runner: lets your own computer do the AI work for your VIRAL OS workspace.
 *
 * It answers prompts with what is installed on this computer:
 *   - Claude Code, signed in to your own Claude account   (engine "claude")
 *   - Ollama, running an open model on your graphics card (engine "ollama")
 *
 * Usage (Node.js 18 or later):
 *   node viral-os-runner.mjs --url https://your-site.vercel.app --token vos_rt_...
 * Options:
 *   --engine auto|claude|ollama   default auto: Claude Code if installed, otherwise Ollama
 *   --model <name>                Claude Code model alias (e.g. sonnet) or Ollama model (default qwen2.5:7b)
 *   --ollama-url <url>            default http://127.0.0.1:11434
 * The token can also come from the VIRAL_OS_TOKEN environment variable, the URL from VIRAL_OS_URL.
 *
 * Nothing runs on this computer except the AI engine answering text prompts: Claude Code runs
 * with every tool turned off (it can't read files or run commands), in an empty temporary folder.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";

const VERSION = "1.0.0";
const args = parseArgs(process.argv.slice(2));
const BASE = (args.url || process.env.VIRAL_OS_URL || "").replace(/\/+$/, "");
const TOKEN = args.token || process.env.VIRAL_OS_TOKEN || "";
const OLLAMA = (args["ollama-url"] || "http://127.0.0.1:11434").replace(/\/+$/, "");
const MODEL = args.model || "";
const CLAUDE_TIMEOUT_MS = 6 * 60_000;

if (!BASE || !TOKEN.startsWith("vos_rt_")) {
  console.error("Usage: node viral-os-runner.mjs --url https://your-site --token vos_rt_...\nCreate the token in VIRAL OS → AI Team → Your computer.");
  process.exit(1);
}

function parseArgs(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.startsWith("--")) continue;
    const [k, v] = a.slice(2).split("=");
    out[k] = v ?? (list[i + 1] && !list[i + 1].startsWith("--") ? list[++i] : "true");
  }
  return out;
}

const log = (...m) => console.log(new Date().toLocaleTimeString(), ...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- engines

function runProcess(cmd, cmdArgs, input, timeoutMs, cwd) {
  return new Promise((resolve, reject) => {
    // On Windows, Claude Code installed with npm is a .cmd file, which needs a shell.
    const win = process.platform === "win32";
    const child = spawn(cmd, win ? cmdArgs.map((x) => (/[\s"]/.test(x) || x === "" ? `"${x.replace(/"/g, '\\"')}"` : x)) : cmdArgs, { shell: win, cwd, windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error((err || out || `exit code ${code}`).trim().slice(0, 600)));
    });
    child.stdin.end(input);
  });
}

async function claudeInstalled() {
  try {
    const v = await runProcess("claude", ["--version"], "", 30_000);
    return v.trim();
  } catch {
    return null;
  }
}

async function askClaude({ system, prompt, json }) {
  const dir = mkdtempSync(join(tmpdir(), "viral-os-"));
  try {
    const sysFile = join(dir, "system.txt");
    writeFileSync(sysFile, json ? `${system}\n\nReply with valid JSON only: no prose, no code fences.` : system, "utf8");
    const cmdArgs = ["-p", "--output-format", "json", "--system-prompt-file", sysFile, "--tools", "", "--max-turns", "1", "--no-session-persistence", "--strict-mcp-config"];
    if (MODEL) cmdArgs.push("--model", MODEL);
    const raw = await runProcess("claude", cmdArgs, prompt, CLAUDE_TIMEOUT_MS, dir);
    let parsed;
    try {
      parsed = JSON.parse(raw.trim().split("\n").filter(Boolean).pop());
    } catch {
      throw new Error(`Claude Code returned something unexpected: ${raw.slice(0, 200)}`);
    }
    if (parsed.is_error || typeof parsed.result !== "string" || !parsed.result.trim()) throw new Error(`Claude Code: ${parsed.result || parsed.subtype || "no answer"}`);
    return { text: parsed.result, model: `claude-code${MODEL ? ` (${MODEL})` : ""}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function ollamaModels() {
  const res = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Ollama answered ${res.status}`);
  return ((await res.json()).models ?? []).map((m) => m.name);
}

async function askOllama({ system, prompt, json, maxTokens }) {
  const model = MODEL || "qwen2.5:7b";
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      ...(json ? { format: "json" } : {}),
      options: { num_predict: maxTokens || 2048, num_ctx: 8192, temperature: json ? 0.3 : 0.7 },
      messages: [
        { role: "system", content: json ? `${system}\n\nReply with valid JSON only.` : system },
        { role: "user", content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(CLAUDE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Ollama: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.message?.content?.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  if (!text) throw new Error("Ollama returned an empty answer");
  return { text, model: `ollama ${model}` };
}

let engine = null;
async function pickEngine() {
  const want = (args.engine || "auto").toLowerCase();
  if (want === "claude" || want === "auto") {
    const v = await claudeInstalled();
    if (v) return { id: "claude", label: `claude-code ${v.split(" ")[0]}${MODEL ? ` ${MODEL}` : ""}`, ask: askClaude };
    if (want === "claude") throw new Error("Claude Code isn't installed or not on PATH. Install it (https://code.claude.com), run `claude` once to sign in, then start this again.");
  }
  if (want === "ollama" || want === "auto") {
    try {
      const models = await ollamaModels();
      const model = MODEL || "qwen2.5:7b";
      if (!models.some((m) => m === model || m.startsWith(`${model}:`) || m.split(":")[0] === model)) {
        throw new Error(`Ollama is running but the model "${model}" isn't downloaded. Run: ollama pull ${model}`);
      }
      return { id: "ollama", label: `ollama ${model}`, ask: askOllama };
    } catch (e) {
      if (want === "ollama") throw e;
      throw new Error(`No AI engine found on this computer. Install Claude Code (and sign in), or Ollama with a model. (${e.message})`);
    }
  }
  throw new Error(`Unknown engine "${want}". Use auto, claude or ollama.`);
}

// ---------------------------------------------------------------- VIRAL OS API

async function call(method, path, body, extraHeaders = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "x-viral-browser-ai": "1", "x-viral-browser-ai-model": engine?.label ?? "runner", ...extraHeaders },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: { message: text.slice(0, 200) } };
  }
  return { status: res.status, ok: res.ok, data };
}

/** Answer one queued prompt from a page you have open. */
async function answerJob(job) {
  const t = Date.now();
  log(`✍  writing an answer (${job.json ? "structured" : "text"}, ${job.prompt.length} chars of prompt)…`);
  try {
    const a = await engine.ask(job);
    await call("POST", "/api/v1/runner/jobs/result", { key: job.key, text: a.text, model: a.model });
    log(`✔  answered in ${Math.round((Date.now() - t) / 1000)}s`);
  } catch (e) {
    log(`✖  couldn't answer: ${e.message}`);
    await call("POST", "/api/v1/runner/jobs/result", { key: job.key, error: e.message });
  }
}

/** Do a scheduled AI Team task: the server hands over each prompt (write, review, maybe a redo) in turn. */
async function runTeamTask(member) {
  const claim = await call("POST", `/api/v1/runner/team/${member.id}/claim`);
  if (!claim.ok || !claim.data?.claimed) return;
  log(`👷 ${member.name} starts their scheduled task`);
  for (let round = 0; round < 8; round++) {
    const r = await call("POST", `/api/v1/runner/team/${member.id}/run`);
    if (r.ok) {
      const run = r.data;
      log(`🏁 ${member.name} finished: ${run.score != null ? `${run.score}/10` : "not scored"}${run.approved ? ", approved and saved" : ", needs a look"}`);
      return;
    }
    const e = r.data?.error ?? {};
    if (r.status === 428 && e.code === "browser_ai_required") {
      const d = e.details;
      const a = await engine.ask(d);
      const saved = await call("POST", "/api/v1/ai/browser-answer", { key: d.key, text: a.text, model: a.model });
      if (!saved.ok) throw new Error(saved.data?.error?.message ?? "couldn't hand the answer to VIRAL OS");
      continue;
    }
    throw new Error(e.message ?? `request failed (${r.status})`);
  }
}

// ---------------------------------------------------------------- main loop

async function main() {
  console.log(`VIRAL OS runner ${VERSION} on ${hostname()}`);
  try {
    engine = await pickEngine();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  log(`AI engine: ${engine.label}`);
  log(`Connected to ${BASE}. Keep this window open; press Ctrl+C to stop.`);
  let failures = 0;
  for (;;) {
    let wait = 20_000;
    try {
      const r = await call("POST", "/api/v1/runner/poll", { engine: engine.label });
      if (r.status === 401 || r.status === 403) {
        console.error(r.data?.error?.message ?? "This computer's token was rejected. Connect it again from AI Team.");
        process.exit(1);
      }
      if (!r.ok) throw new Error(r.data?.error?.message ?? `poll failed (${r.status})`);
      if (failures) log("reconnected");
      failures = 0;
      const { jobs = [], team = [], nextPollMs = 20_000 } = r.data;
      for (const job of jobs) await answerJob(job);
      for (const m of team) {
        try {
          await runTeamTask(m);
        } catch (e) {
          log(`✖  ${m.name}'s task failed: ${e.message}`);
        }
      }
      wait = jobs.length || team.length ? 200 : nextPollMs;
    } catch (e) {
      failures++;
      wait = Math.min(60_000, 3000 * failures);
      log(`connection problem (${e.message}); retrying in ${Math.round(wait / 1000)}s`);
    }
    await sleep(wait);
  }
}

main();
