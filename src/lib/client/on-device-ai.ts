"use client";

import type { MLCEngineInterface } from "@mlc-ai/web-llm";

/**
 * On-device AI: a free open model that runs in the visitor's browser on their graphics chip (WebGPU),
 * with no API key and no per-use cost. The server hands it prompts when no paid provider can answer
 * (see src/lib/services/browser-ai.ts). The model downloads once and is cached by the browser.
 */
export const ON_DEVICE_MODELS = [
  { id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC", label: "Light", size: "about 1 GB", note: "Fastest; for older or low-memory computers." },
  { id: "Qwen2.5-3B-Instruct-q4f16_1-MLC", label: "Balanced", size: "about 2 GB", note: "Recommended for most computers." },
  { id: "Qwen2.5-7B-Instruct-q4f16_1-MLC", label: "Best", size: "about 5 GB", note: "Best writing; needs a strong graphics card." },
] as const;
export const DEFAULT_MODEL = ON_DEVICE_MODELS[1].id;
const CONTEXT_WINDOW = 8192;
const SETTINGS_KEY = "viralos.onDeviceAI";

type Settings = { enabled: boolean; model: string };
export type OnDeviceState = {
  phase: "idle" | "loading" | "generating" | "ready" | "error";
  progress: number; // 0..1 while loading
  detail: string;
  model: string;
};

function readSettings(): Settings {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(SETTINGS_KEY) : null;
    const s = raw ? (JSON.parse(raw) as Partial<Settings>) : {};
    const model = ON_DEVICE_MODELS.some((m) => m.id === s.model) ? s.model! : DEFAULT_MODEL;
    return { enabled: s.enabled !== false, model };
  } catch {
    return { enabled: true, model: DEFAULT_MODEL };
  }
}

export function getSettings(): Settings {
  return readSettings();
}

export function saveSettings(next: Partial<Settings>) {
  const merged = { ...readSettings(), ...next };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
  } catch {
    // storage unavailable: the setting lasts for this page only
  }
  if (next.model && enginePromise && loadedModel !== next.model) void unload();
  emit({ ...state, model: merged.model });
}

/** Quick synchronous check used to tell the server whether this browser can take a prompt. */
export function hasWebGPU() {
  return typeof navigator !== "undefined" && "gpu" in navigator && gpuUsable !== false;
}

let gpuUsable: boolean | undefined;
export async function checkSupport(): Promise<{ ok: boolean; reason?: string }> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) return { ok: false, reason: "This browser has no WebGPU. Use Chrome or Edge on a computer." };
  try {
    const adapter = await (navigator as Navigator & { gpu: { requestAdapter(): Promise<unknown | null> } }).gpu.requestAdapter();
    gpuUsable = !!adapter;
    return adapter ? { ok: true } : { ok: false, reason: "WebGPU is present but no usable graphics adapter was found." };
  } catch (err) {
    gpuUsable = false;
    return { ok: false, reason: describeError(err) };
  }
}

/** Headers sent with every API request so the server knows it may hand prompts to this browser. */
export function onDeviceHeaders(): Record<string, string> {
  const s = readSettings();
  if (!s.enabled || !hasWebGPU()) return {};
  return { "x-viral-browser-ai": "1", "x-viral-browser-ai-model": s.model };
}

/**
 * A readable reason from whatever was thrown. The model runs in a worker, and errors that cross from it
 * (or from WebGPU) are often plain strings or objects rather than Error instances.
 */
export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name || "Unknown error";
  if (typeof err === "string") return err || "Unknown error";
  if (err && typeof err === "object") {
    const o = err as { message?: unknown; reason?: unknown; error?: unknown; name?: unknown };
    for (const v of [o.message, o.reason, o.error, o.name]) {
      if (typeof v === "string" && v) return v;
      if (v instanceof Error && v.message) return v.message;
    }
    try {
      const json = JSON.stringify(err);
      if (json && json !== "{}") return json.slice(0, 300);
    } catch {
      // not serialisable
    }
  }
  return String(err ?? "Unknown error");
}

// ---- state store (for the progress indicator and the settings panel) ----
let state: OnDeviceState = { phase: "idle", progress: 0, detail: "", model: DEFAULT_MODEL };
const listeners = new Set<() => void>();
function emit(next: OnDeviceState) {
  state = next;
  listeners.forEach((l) => l());
}
export const onDeviceStore = {
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  get: () => state,
  server: (): OnDeviceState => ({ phase: "idle", progress: 0, detail: "", model: DEFAULT_MODEL }),
};

// ---- engine ----
let enginePromise: Promise<MLCEngineInterface> | null = null;
let loadedModel: string | null = null;
let worker: Worker | null = null;

async function unload() {
  const p = enginePromise;
  enginePromise = null;
  loadedModel = null;
  try {
    await (await p)?.unload();
  } catch {
    // ignore
  }
  worker?.terminate();
  worker = null;
}

export function loadModel(): Promise<MLCEngineInterface> {
  const { model } = readSettings();
  if (enginePromise && loadedModel === model) return enginePromise;
  if (enginePromise) void unload();
  loadedModel = model;
  emit({ phase: "loading", progress: 0, detail: "Starting the on-device AI…", model });
  enginePromise = (async () => {
    const support = await checkSupport();
    if (!support.ok) throw new Error(support.reason);
    const { CreateWebWorkerMLCEngine } = await import("@mlc-ai/web-llm");
    worker = new Worker(new URL("./on-device-ai.worker.ts", import.meta.url), { type: "module" });
    const engine = await CreateWebWorkerMLCEngine(
      worker,
      model,
      { initProgressCallback: (r) => emit({ phase: "loading", progress: r.progress, detail: r.text, model }) },
      { context_window_size: CONTEXT_WINDOW },
    );
    emit({ phase: "ready", progress: 1, detail: "On-device AI is ready.", model });
    return engine;
  })().catch((err) => {
    enginePromise = null;
    loadedModel = null;
    worker?.terminate();
    worker = null;
    console.error("[on-device AI] model failed to load", err);
    emit({ phase: "error", progress: 0, detail: describeError(err), model });
    throw err;
  });
  return enginePromise;
}

export async function isModelDownloaded(model = readSettings().model) {
  try {
    const { hasModelInCache } = await import("@mlc-ai/web-llm");
    return await hasModelInCache(model);
  } catch {
    return false;
  }
}

export async function removeDownloadedModel(model = readSettings().model) {
  if (loadedModel === model) await unload();
  const { deleteModelAllInfoInCache } = await import("@mlc-ai/web-llm");
  await deleteModelAllInfoInCache(model);
  emit({ phase: "idle", progress: 0, detail: "", model: readSettings().model });
}

/** Constrains JSON mode to an object or array, the shapes the server's prompts ask for. */
const ANY_JSON_SCHEMA = JSON.stringify({ type: ["object", "array"] });

function isGrammarError(err: unknown) {
  const text = `${(err as { name?: string })?.name ?? ""} ${describeError(err)}`;
  return /GrammarMatcherInitError|grammar/i.test(text);
}

// One prompt at a time: the model runs on a single GPU context.
let queue: Promise<unknown> = Promise.resolve();

export type OnDevicePrompt = { system: string; prompt: string; maxTokens: number; json: boolean };

export function generateOnDevice(req: OnDevicePrompt): Promise<{ text: string; model: string }> {
  const run = async () => {
    const engine = await loadModel();
    const model = loadedModel ?? readSettings().model;
    emit({ phase: "generating", progress: 1, detail: "Writing with on-device AI…", model });
    try {
      // Keep prompt + answer inside the context window (≈3.5 characters per token).
      const promptTokens = Math.ceil((req.system.length + req.prompt.length) / 3.5);
      const maxTokens = Math.max(256, Math.min(req.maxTokens, CONTEXT_WINDOW - promptTokens - 64));
      const ask = (jsonMode: boolean) =>
        engine.chat.completions.create({
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.prompt },
          ],
          max_tokens: maxTokens,
          temperature: 0.7,
          // web-llm's json_object mode needs a schema *string*: without one its grammar compiler gets
          // `undefined` and fails with "Cannot pass non-string to std::string".
          ...(jsonMode ? { response_format: { type: "json_object" as const, schema: ANY_JSON_SCHEMA } } : {}),
        });
      let res;
      try {
        res = await ask(req.json);
      } catch (err) {
        if (!req.json || !isGrammarError(err)) throw err;
        // JSON mode couldn't start on this model: ask again without it. The prompt already asks for JSON,
        // and the server's reader tolerates code fences and surrounding text.
        console.warn("[on-device AI] JSON mode unavailable, retrying without it", err);
        res = await ask(false);
      }
      emit({ ...state, phase: "ready", detail: "On-device AI is ready." });
      return { text: res.choices[0]?.message?.content ?? "", model };
    } catch (err) {
      console.error("[on-device AI] generation failed", err);
      // A failed run can leave the GPU context unusable (lost device, out of memory): start fresh next time.
      void unload();
      emit({ phase: "error", progress: 0, detail: describeError(err), model });
      throw err;
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}
