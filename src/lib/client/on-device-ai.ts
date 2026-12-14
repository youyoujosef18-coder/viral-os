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
const contextWindowFor = (model: string) => (model.includes("7B") ? 4096 : CONTEXT_WINDOW);
const SETTINGS_KEY = "viralos.onDeviceAI";

type Settings = { enabled: boolean; model: string; gpuCrashes?: number; disabledReason?: string };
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
    return { enabled: s.enabled !== false, model, gpuCrashes: s.gpuCrashes ?? 0, disabledReason: s.disabledReason };
  } catch {
    return { enabled: true, model: DEFAULT_MODEL, gpuCrashes: 0 };
  }
}

export function getSettings(): Settings {
  return readSettings();
}

export function saveSettings(next: Partial<Settings>) {
  const merged = { ...readSettings(), ...next };
  // Turning it back on by hand starts over: the owner chose to try again.
  if (next.enabled === true) {
    merged.gpuCrashes = 0;
    delete merged.disabledReason;
  }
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
let gpuCrashedThisPage = false;

/** Which graphics chip the browser gives WebGPU. Laptops with two GPUs often get the built-in one. */
export type GpuInfo = { vendor: string; architecture: string; description: string; integrated: boolean };
const GPU_KEY = "viralos.gpu";
type Adapter = { info?: { vendor?: string; architecture?: string; description?: string; device?: string }; isFallbackAdapter?: boolean };

function describeAdapter(a: Adapter): GpuInfo {
  const vendor = a.info?.vendor?.toLowerCase() ?? "";
  const architecture = a.info?.architecture ?? "";
  return {
    vendor,
    architecture,
    description: a.info?.description || a.info?.device || "",
    integrated: !!a.isFallbackAdapter || /intel|qualcomm|arm|imagination|apple/.test(vendor) || /^gen-/.test(architecture),
  };
}

/** The last graphics chip seen, remembered so requests can be routed before the async check finishes. */
export function lastGpu(): GpuInfo | null {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(GPU_KEY) : null;
    return raw ? (JSON.parse(raw) as GpuInfo) : null;
  } catch {
    return null;
  }
}

export async function checkSupport(): Promise<{ ok: boolean; reason?: string; gpu?: GpuInfo }> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) return { ok: false, reason: "This browser has no WebGPU. Use Chrome or Edge on a computer." };
  try {
    const adapter = await (navigator as Navigator & { gpu: { requestAdapter(o?: { powerPreference?: string }): Promise<Adapter | null> } }).gpu.requestAdapter({ powerPreference: "high-performance" });
    gpuUsable = !!adapter;
    if (!adapter) return { ok: false, reason: "WebGPU is present but no usable graphics adapter was found." };
    const gpu = describeAdapter(adapter);
    const before = lastGpu();
    try {
      localStorage.setItem(GPU_KEY, JSON.stringify(gpu));
    } catch {
      // storage unavailable
    }
    // On-device AI was turned off after crashes on a built-in chip; a dedicated card is a fresh start.
    if (!gpu.integrated && before?.integrated && readSettings().gpuCrashes) saveSettings({ enabled: true });
    return { ok: true, gpu };
  } catch (err) {
    gpuUsable = false;
    return { ok: false, reason: describeError(err) };
  }
}

/** Headers sent with every API request so the server knows it may hand prompts to this browser. */
export function onDeviceHeaders(): Record<string, string> {
  const s = readSettings();
  if (!s.enabled || !hasWebGPU()) return {};
  // After a graphics crash the GPU stays unusable until the page reloads.
  if (gpuCrashedThisPage) return {};
  return { "x-viral-browser-ai": "1", "x-viral-browser-ai-model": effectiveModel(s.model) };
}

/** Built-in graphics chips reset under the larger models (seen on Intel Iris Xe), so they get the Light one. */
export function effectiveModel(model: string) {
  return lastGpu()?.integrated ? ON_DEVICE_MODELS[0].id : model;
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
  const model = effectiveModel(readSettings().model);
  if (enginePromise && loadedModel === model) return enginePromise;
  if (enginePromise) void unload();
  loadedModel = model;
  emit({ phase: "loading", progress: 0, detail: "Starting the on-device AI…", model });
  enginePromise = (async () => {
    const support = await checkSupport();
    if (!support.ok) throw new Error(support.reason);
    // Runs on the page itself (WebGPU work is asynchronous, so the page stays usable). The web-worker engine
    // failed every generation with "Object has already been disposed" and hid the stack trace.
    const { CreateMLCEngine } = await import("@mlc-ai/web-llm");
    const engine = await CreateMLCEngine(
      model,
      { initProgressCallback: (r) => emit({ phase: "loading", progress: r.progress, detail: r.text, model }) },
      // The 7B model leaves little graphics memory spare; a shorter context keeps its working memory smaller.
      { context_window_size: contextWindowFor(model) },
    );
    await limitPrefillChunks(engine, model);
    emit({ phase: "ready", progress: 1, detail: "On-device AI is ready.", model });
    return engine;
  })().catch((err) => {
    enginePromise = null;
    loadedModel = null;
    worker?.terminate();
    worker = null;
    console.error("[on-device AI] model failed to load", err, (err as Error)?.stack);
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

const JSON_INSTRUCTION =
  "Reply with only valid JSON that matches the requested structure: no markdown, no code fences, no comments and no text before or after the JSON.";

/**
 * Integrated graphics (Intel, Qualcomm, ARM) share system memory and Windows resets the GPU when one
 * piece of GPU work runs for more than ~2 seconds. web-llm reads the prompt in chunks of the model's
 * compiled size (1,024 tokens), which on these chips takes long enough to trigger the reset ("Device
 * was lost"). Smaller chunks fit inside the memory the model already reserved and keep each step short.
 */
async function limitPrefillChunks(engine: MLCEngineInterface, model: string) {
  try {
    const adapter = await (navigator as Navigator & { gpu: { requestAdapter(): Promise<{ info?: { vendor?: string; architecture?: string }; isFallbackAdapter?: boolean } | null> } }).gpu.requestAdapter();
    const vendor = adapter?.info?.vendor?.toLowerCase() ?? "";
    const integrated = !!adapter?.isFallbackAdapter || /intel|qualcomm|arm|imagination/.test(vendor) || /^gen-/.test(adapter?.info?.architecture ?? "");
    if (!integrated) return;
    const pipeline = (engine as unknown as { loadedModelIdToPipeline?: Map<string, { prefillChunkSize?: number }> }).loadedModelIdToPipeline?.get(model);
    if (pipeline && typeof pipeline.prefillChunkSize === "number" && pipeline.prefillChunkSize > INTEGRATED_PREFILL_CHUNK) {
      pipeline.prefillChunkSize = INTEGRATED_PREFILL_CHUNK;
    }
  } catch {
    // Best effort: without it the model still runs on most hardware.
  }
}
const INTEGRATED_PREFILL_CHUNK = 128;

// One prompt at a time: the model runs on a single GPU context.
let queue: Promise<unknown> = Promise.resolve();

export type OnDevicePrompt = { system: string; prompt: string; maxTokens: number; json: boolean };

/** The next smaller model, used when the graphics card runs out of memory. */
function smallerModel(model: string): string | null {
  const i = ON_DEVICE_MODELS.findIndex((m) => m.id === model);
  return i > 0 ? ON_DEVICE_MODELS[i - 1].id : null;
}

/** WebGPU ran out of memory or lost the device; everything after that fails with "already been disposed". */
export function isOutOfGpuMemory(err: unknown) {
  return /device was lost|devicelost|device lost|out of memory|insufficient memory|already been disposed|allocation|mapasync|unmapped|aborterror|gpu ?device/i.test(`${(err as { name?: string })?.name ?? ""} ${describeError(err)}`);
}

export class OnDeviceGpuError extends Error {}

export function generateOnDevice(req: OnDevicePrompt): Promise<{ text: string; model: string }> {
  const run = async (): Promise<{ text: string; model: string }> => {
    try {
      return await runOnce(req);
    } catch (err) {
      if (!isOutOfGpuMemory(err)) throw err;
      gpuCrashedThisPage = true;
      // The graphics driver gave up (out of memory, or Windows reset the GPU). After that the GPU is
      // unusable until the page reloads, so never retry here: retrying resets the GPU again.
      const settings = readSettings();
      const current = loadedModel ?? settings.model;
      const crashes = (settings.gpuCrashes ?? 0) + 1;
      const smaller = smallerModel(current);
      await unload();
      if (crashes >= 2 || !smaller) {
        const reason = `This computer's graphics driver crashed while running on-device AI (${describeError(err).slice(0, 120)}), so it's turned off in this browser to protect your computer. Add a free Gemini or Groq key in the owner console instead, or turn it back on to try the smallest model.`;
        saveSettings({ enabled: false, gpuCrashes: crashes, disabledReason: reason, ...(smaller ? { model: smaller } : {}) });
        emit({ phase: "error", progress: 0, detail: reason, model: current });
        throw new OnDeviceGpuError(reason);
      }
      const label = ON_DEVICE_MODELS.find((m) => m.id === smaller)?.label ?? smaller;
      console.warn(`[on-device AI] graphics driver failed with ${current}; switching to ${smaller}`);
      saveSettings({ model: smaller, gpuCrashes: crashes });
      const msg = `Your graphics card couldn't run the ${ON_DEVICE_MODELS.find((m) => m.id === current)?.label ?? current} model. On-device AI switched to the ${label} model: reload the page and try again.`;
      emit({ phase: "error", progress: 0, detail: msg, model: smaller });
      throw new OnDeviceGpuError(msg);
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

async function runOnce(req: OnDevicePrompt): Promise<{ text: string; model: string }> {
  {
    const engine = await loadModel();
    const model = loadedModel ?? readSettings().model;
    emit({ phase: "generating", progress: 1, detail: "Writing with on-device AI…", model });
    try {
      // Keep prompt + answer inside the context window (≈3.5 characters per token).
      const promptTokens = Math.ceil((req.system.length + req.prompt.length) / 3.5);
      const maxTokens = Math.max(256, Math.min(req.maxTokens, contextWindowFor(model) - promptTokens - 64));
      // JSON is requested in the instructions, not with web-llm's json_object mode: in web-llm 0.2.89 that mode
      // crashes inside its grammar matcher ("Cannot pass non-string to std::string", then "Cannot pass deleted
      // object as a pointer of type GrammarMatcher") and leaves the engine unusable. The server's JSON reader
      // tolerates code fences and text around the JSON, and checks the result against the expected shape.
      const system = req.json ? `${req.system}\n\n${JSON_INSTRUCTION}` : req.system;
      const res = await engine.chat.completions.create({
        messages: [
          { role: "system", content: system },
          { role: "user", content: req.prompt },
        ],
        max_tokens: maxTokens,
        temperature: req.json ? 0.4 : 0.7,
      });
      emit({ ...state, phase: "ready", detail: "On-device AI is ready." });
      return { text: res.choices[0]?.message?.content ?? "", model };
    } catch (err) {
      console.error("[on-device AI] generation failed", err, (err as Error)?.stack);
      // A failed run can leave the GPU context unusable (lost device, out of memory): start fresh next time.
      void unload();
      emit({ phase: "error", progress: 0, detail: describeError(err), model });
      throw err;
    }
  }
}
