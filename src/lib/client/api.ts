"use client";

import { describeError, generateOnDevice, onDeviceHeaders, type OnDevicePrompt } from "./on-device-ai";
import { announceComputerWork, computerHeaders } from "./computer-ai";

export class ClientApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public details?: unknown) {
    super(message);
  }
  get notConfigured() {
    return this.code === "not_configured";
  }
}

async function send(method: string, url: string, body: unknown) {
  const isForm = typeof FormData !== "undefined" && body instanceof FormData;
  const headers: Record<string, string> = { ...(typeof window !== "undefined" ? { ...onDeviceHeaders(), ...computerHeaders() } : {}) };
  if (body && !isForm) headers["Content-Type"] = "application/json";
  return fetch(url, {
    method,
    headers,
    body: body ? (isForm ? (body as FormData) : JSON.stringify(body)) : undefined,
    credentials: "same-origin",
  });
}

/** How many prompts one request may hand to the on-device model (each AI step in a task is one). */
const MAX_ON_DEVICE_ROUNDS = 8;

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  for (let round = 0; ; round++) {
    const res = await send(method, url, body);
    if (res.status === 401 && typeof window !== "undefined" && !url.startsWith("/api/auth")) {
      // Full reload on purpose: clears all client caches after the session ends.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    }
    const text = await res.text();
    let data: { error?: { message?: string; code?: string; details?: unknown } } | null = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON: the hosting platform answered instead of the app (usually a timeout).
      if (res.ok) throw new ClientApiError(502, "The server sent an unreadable answer. Try again.", "bad_response");
      throw new ClientApiError(res.status, res.status === 504 ? "This took longer than the server allows. Try again; if it keeps happening, the AI provider is too slow right now." : `The server had a problem (${res.status}). Try again.`, "server_error");
    }
    if (res.ok) return data as unknown as T;
    const e = data?.error ?? {};

    // No paid AI provider could answer: write the answer with the on-device model, store it, repeat the request.
    if (res.status === 428 && e.code === "browser_ai_required" && round < MAX_ON_DEVICE_ROUNDS) {
      const d = e.details as { key: string; via?: string } & OnDevicePrompt;
      // Queued for the user's connected computer: wait for its answer, then repeat the request.
      if (d.via === "runner") {
        await waitForComputer(d.key);
        continue;
      }
      let answer: { text: string; model: string };
      try {
        answer = await generateOnDevice(d);
      } catch (err) {
        throw new ClientApiError(503, `On-device AI couldn't run: ${describeError(err)}`, "on_device_failed");
      }
      const saved = await send("POST", "/api/v1/ai/browser-answer", { key: d.key, text: answer.text, model: answer.model });
      if (!saved.ok) throw new ClientApiError(saved.status, "Couldn't hand the on-device answer to the server.", "on_device_failed");
      continue;
    }
    throw new ClientApiError(res.status, e.message ?? `Request failed (${res.status})`, e.code, e.details);
  }
}

/** How long the browser waits for the connected computer to answer one prompt. */
const COMPUTER_WAIT_MS = 5 * 60_000;

async function waitForComputer(key: string) {
  announceComputerWork("writing");
  const started = Date.now();
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const res = await fetch(`/api/v1/ai/remote-jobs?key=${key}`, { credentials: "same-origin" });
      const data = res.ok ? ((await res.json()) as { status: string; error: string | null; online: boolean }) : null;
      if (data?.status === "done") return;
      if (data?.status === "failed") throw new ClientApiError(502, `Your computer couldn't answer: ${data.error ?? "unknown error"}`, "computer_failed");
      if (data && !data.online && Date.now() - started > 90_000) throw new ClientApiError(503, "Your computer went offline. Start the VIRAL OS runner again and retry.", "runner_offline");
      if (Date.now() - started > COMPUTER_WAIT_MS) throw new ClientApiError(504, "Your computer is taking too long to answer. Check the runner window on it, then try again.", "computer_timeout");
    }
  } finally {
    announceComputerWork("done");
  }
}

export const api = {
  get: <T>(url: string) => request<T>("GET", url),
  post: <T>(url: string, body?: unknown) => request<T>("POST", url, body ?? {}),
  put: <T>(url: string, body: unknown) => request<T>("PUT", url, body),
  patch: <T>(url: string, body: unknown) => request<T>("PATCH", url, body),
  del: <T>(url: string, body?: unknown) => request<T>("DELETE", url, body),
  upload: <T>(url: string, form: FormData) => request<T>("POST", url, form),
};

/** Human-readable error text including validation detail lists. */
export function errorText(err: unknown): string {
  if (err instanceof ClientApiError) {
    if (Array.isArray(err.details) && err.details.length && typeof err.details[0] === "string") return `${err.message} ${(err.details as string[]).join(" ")}`;
    if (err.code === "validation" && Array.isArray(err.details)) {
      return (err.details as { path: (string | number)[]; message: string }[]).map((d) => `${d.path.join(".") || "input"}: ${d.message}`).join("; ");
    }
    return err.message;
  }
  return err instanceof Error ? err.message : "Something went wrong";
}
