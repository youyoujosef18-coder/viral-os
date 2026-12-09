import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-request facts about the caller's browser that AI code needs: whether it can run the
 * on-device model (it says so with the x-viral-browser-ai header) and which model it runs.
 * Dependency-free so env.ts and the AI providers can both read it.
 */
export type BrowserAIContext = { userId: string; capable: boolean; model: string | null };

const store = new AsyncLocalStorage<BrowserAIContext>();

export function runWithBrowserAI<T>(ctx: BrowserAIContext, fn: () => T): T {
  return store.run(ctx, fn);
}

export function browserAIContext(): BrowserAIContext | undefined {
  return store.getStore();
}

export const BROWSER_AI_HEADER = "x-viral-browser-ai";
export const BROWSER_AI_MODEL_HEADER = "x-viral-browser-ai-model";
