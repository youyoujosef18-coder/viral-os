import { createHash } from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import { schema, serviceDb } from "../db/client";
import { ApiError } from "../api/errors";

/**
 * On-device AI handoff. When no server-side AI provider can answer and the caller's browser can run
 * the in-browser model, the server replies 428 "browser_ai_required" with the exact prompt. The browser
 * generates the text, stores it here (POST /api/v1/ai/browser-answer) and repeats the same request; this
 * time the server finds the answer, validates it like any provider's output, and carries on.
 */
export const ANSWER_TTL_MS = 60 * 60_000;
export const MAX_ANSWER_CHARS = 60_000;

/** Stable key for one prompt. Digits are ignored so timestamps or counts inside a prompt can't break the match. */
export function promptKey(system: string, prompt: string) {
  return createHash("sha256").update(`${system}\u0000${prompt}`.replace(/\d+/g, "#")).digest("hex");
}

export type BrowserAIRequest = { key: string; system: string; prompt: string; maxTokens: number; json: boolean };

export class BrowserAIRequiredError extends ApiError {
  /** via "runner": the prompt is queued for the user's connected computer; the browser waits for it. */
  constructor(request: BrowserAIRequest, via: "browser" | "runner" = "browser") {
    super(428, via === "runner" ? "Your computer is writing this answer." : "This needs the on-device AI model in your browser.", "browser_ai_required", { ...request, via });
  }
}

export async function findBrowserAnswer(userId: string, key: string) {
  const [row] = await serviceDb()
    .select()
    .from(schema.aiBrowserAnswers)
    .where(and(eq(schema.aiBrowserAnswers.userId, userId), eq(schema.aiBrowserAnswers.key, key)));
  if (!row || Date.now() - row.createdAt.getTime() > ANSWER_TTL_MS) return null;
  return row;
}

export async function saveBrowserAnswer(userId: string, key: string, text: string, model: string | null) {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new ApiError(400, "Invalid answer key.", "invalid_value");
  if (text.length > MAX_ANSWER_CHARS) throw new ApiError(400, "The answer is too long.", "invalid_value");
  const db = serviceDb();
  await db.delete(schema.aiBrowserAnswers).where(and(eq(schema.aiBrowserAnswers.userId, userId), lt(schema.aiBrowserAnswers.createdAt, new Date(Date.now() - ANSWER_TTL_MS))));
  await db
    .insert(schema.aiBrowserAnswers)
    .values({ userId, key, text, model })
    .onConflictDoUpdate({ target: [schema.aiBrowserAnswers.userId, schema.aiBrowserAnswers.key], set: { text, model, createdAt: new Date() } });
}
