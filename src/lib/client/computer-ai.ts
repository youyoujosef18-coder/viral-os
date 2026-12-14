"use client";

/**
 * Whether the user's connected computer (the VIRAL OS runner with Claude Code or Ollama) is online.
 * The notifications poll keeps this fresh; API requests then tell the server it may queue prompts for it.
 */
export type ComputerInfo = { name: string; engine: string | null };
const KEY = "viralos.computerAI";
const FRESH_MS = 75_000;

let current: { info: ComputerInfo | null; at: number } | null = null;
const listeners = new Set<() => void>();

function load() {
  if (current || typeof sessionStorage === "undefined") return;
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw) current = JSON.parse(raw) as { info: ComputerInfo | null; at: number };
  } catch {
    // storage unavailable
  }
}

export function setComputer(info: ComputerInfo | null) {
  current = { info, at: Date.now() };
  try {
    sessionStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // storage unavailable: the status lasts for this page only
  }
  for (const l of listeners) l();
}

export function getComputer(): ComputerInfo | null {
  load();
  return current && Date.now() - current.at < FRESH_MS ? current.info : null;
}

export function subscribeComputer(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function computerHeaders(): Record<string, string> {
  return getComputer() ? { "x-viral-runner": "1" } : {};
}

/** Tell the page (e.g. the AI Team office) that the computer is working on a prompt. */
export function announceComputerWork(state: "writing" | "done") {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("viral:computer-ai", { detail: { state } }));
}
