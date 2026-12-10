import { sql } from "drizzle-orm";
import { schema, serviceDb } from "../../db/client";
import { logger } from "../../logger";

/**
 * Remembers which AI providers are failing for a lasting reason (bad key, no credit, billing, unknown
 * model) so tasks try working providers first and the app doesn't present a broken key as available.
 * Rate limits, timeouts and outages are not recorded as broken. A record expires after BROKEN_FOR_MS,
 * and saving a new key or running "Test AI providers" refreshes it.
 */
const KEY = "ai_provider_health";
const BROKEN_FOR_MS = 6 * 3600_000;
const CACHE_MS = 30_000;

type Entry = { ok: boolean; error?: string; model?: string; at: string };
let cache: { at: number; value: Record<string, Entry> } | null = null;
let enabledInTests = false;

/** Tests opt in; elsewhere health tracking is always on. */
export function enableAIHealthForTests(on: boolean) {
  enabledInTests = on;
  cache = null;
}
const active = () => process.env.NODE_ENV !== "test" || enabledInTests;

/** A failure that won't fix itself: auth, billing, credit or an unknown model. */
export function isLastingFailure(err: unknown): boolean {
  const status = (err as { status?: number }).status;
  const msg = `${(err as Error)?.message ?? ""}`.toLowerCase();
  if (status === 429 && !/quota|credit|billing/.test(msg)) return false;
  if (status && status >= 500) return false;
  return (
    [400, 401, 402, 403, 404].includes(status ?? 0) ||
    /invalid.*key|incorrect api key|api key not valid|credit balance|insufficient_quota|exceeded your current quota|billing|credit card|payment|model.*(not found|does not exist)|permission denied/.test(msg)
  );
}

export async function loadAIHealth(): Promise<Record<string, Entry>> {
  if (!active()) return {};
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  try {
    const [row] = await serviceDb().select().from(schema.appSettings).where(sql`${schema.appSettings.key} = ${KEY}`);
    cache = { at: Date.now(), value: (row?.value as Record<string, Entry>) ?? {} };
  } catch (err) {
    logger.warn("ai health: load failed", { err: (err as Error).message });
    cache = { at: Date.now(), value: {} };
  }
  return cache.value;
}

export async function recordAIHealth(provider: string, ok: boolean, detail?: { error?: string; model?: string }) {
  if (!active()) return;
  const current = (await loadAIHealth())[provider];
  // Only write when something changed (or a failure record is getting old), to keep calls fast.
  if (current && current.ok === ok && (ok || Date.now() - Date.parse(current.at) < BROKEN_FOR_MS / 2)) return;
  const entry: Entry = { ok, at: new Date().toISOString(), ...(detail?.error ? { error: detail.error.slice(0, 300) } : {}), ...(detail?.model ? { model: detail.model } : {}) };
  try {
    await serviceDb().execute(sql`
      insert into app_settings (key, value, updated_at) values (${KEY}, ${JSON.stringify({ [provider]: entry })}::jsonb, now())
      on conflict (key) do update set value = app_settings.value || excluded.value, updated_at = now()`);
    if (cache) cache.value = { ...cache.value, [provider]: entry };
  } catch (err) {
    logger.warn("ai health: record failed", { err: (err as Error).message });
  }
}

/** Forget a provider's record, e.g. after the owner saves a new key for it. */
export async function clearAIHealth(providers: string[]) {
  if (!active() || !providers.length) return;
  try {
    for (const p of providers) await serviceDb().execute(sql`update app_settings set value = value - ${p}, updated_at = now() where key = ${KEY}`);
  } catch (err) {
    logger.warn("ai health: clear failed", { err: (err as Error).message });
  }
  cache = null;
}

/** The provider's recent lasting failure, if any. */
export function brokenReason(health: Record<string, Entry>, provider: string): string | null {
  const e = health[provider];
  if (!e || e.ok) return null;
  return Date.now() - Date.parse(e.at) < BROKEN_FOR_MS ? (e.error ?? "failing") : null;
}
