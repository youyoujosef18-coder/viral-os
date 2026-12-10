import { COMPAT_PROVIDERS } from "./ai-catalog";
import { hkdfSync } from "node:crypto";

/**
 * Fills app settings from what the hosting platform already provides, so a Vercel project
 * linked to Supabase through the Vercel Marketplace works without adding variables by hand.
 * Anything set explicitly always wins.
 *
 *   DATABASE_URL          ← POSTGRES_URL (Supabase integration, transaction pooler)
 *   DATABASE_POOLER       ← "true" when the URL is a transaction pooler (port 6543)
 *   REDIS_URL             ← KV_URL (Upstash Redis via the Vercel Marketplace; rediss:// TCP URL)
 *   APP_URL               ← https://VERCEL_PROJECT_PRODUCTION_URL
 *   SESSION_SECRET        ← derived from SUPABASE_JWT_SECRET (HKDF, own label)
 *   TOKEN_ENCRYPTION_KEY  ← derived from SUPABASE_JWT_SECRET (HKDF, own label)
 *   STORAGE_PROVIDER      ← "supabase" on Vercel when Supabase URL + service key exist
 *   NEXT_PUBLIC_SUPABASE_URL ← SUPABASE_URL
 *   AI_PROVIDER / IMAGE_PROVIDER ← when not chosen: the provider of a pasted Anthropic/OpenAI key,
 *                                   else "gateway" (Vercel AI Gateway) on Vercel or with AI_GATEWAY_API_KEY
 *
 * The derived secrets stay stable as long as the Supabase JWT secret does. Set SESSION_SECRET and
 * TOKEN_ENCRYPTION_KEY yourself to decouple them.
 */
export type EnvMap = Record<string, string | undefined>;

export function resolveEnv<T extends EnvMap>(raw: T): T & EnvMap {
  const e: EnvMap = { ...raw };
  const has = (k: string) => !!e[k] && e[k]!.trim().length > 0;

  if (!has("DATABASE_URL") && has("POSTGRES_URL")) e.DATABASE_URL = cleanPostgresUrl(e.POSTGRES_URL!);
  if (!has("DATABASE_POOLER") && has("DATABASE_URL") && isTransactionPooler(e.DATABASE_URL!)) e.DATABASE_POOLER = "true";

  if (!has("REDIS_URL") && has("KV_URL") && /^rediss?:\/\//.test(e.KV_URL!)) e.REDIS_URL = e.KV_URL;

  if (!has("APP_URL") && has("VERCEL_PROJECT_PRODUCTION_URL")) e.APP_URL = `https://${e.VERCEL_PROJECT_PRODUCTION_URL}`;

  if (has("SUPABASE_JWT_SECRET")) {
    const seed = e.SUPABASE_JWT_SECRET!;
    if (!has("SESSION_SECRET")) e.SESSION_SECRET = derive(seed, "viral-os/session-secret/v1", 48);
    if (!has("TOKEN_ENCRYPTION_KEY")) e.TOKEN_ENCRYPTION_KEY = derive(seed, "viral-os/token-encryption-key/v1", 32);
  }

  if (!has("NEXT_PUBLIC_SUPABASE_URL") && has("SUPABASE_URL")) e.NEXT_PUBLIC_SUPABASE_URL = e.SUPABASE_URL;
  if (!has("STORAGE_PROVIDER") && has("VERCEL") && has("NEXT_PUBLIC_SUPABASE_URL") && has("SUPABASE_SERVICE_ROLE_KEY")) {
    // Vercel's filesystem is read-only, so local storage can't hold uploads there.
    e.STORAGE_PROVIDER = "supabase";
  }
  // With no provider chosen, a pasted key picks its provider; otherwise Vercel AI Gateway when reachable.
  const gatewayOk = has("VERCEL") || has("AI_GATEWAY_API_KEY");
  if (!has("AI_PROVIDER")) {
    if (has("ANTHROPIC_API_KEY")) e.AI_PROVIDER = "anthropic";
    else if (has("OPENAI_API_KEY")) e.AI_PROVIDER = "openai";
    else if (COMPAT_PROVIDERS.some((p) => has(p.keyVar))) e.AI_PROVIDER = COMPAT_PROVIDERS.find((p) => has(p.keyVar))!.id;
    else if (gatewayOk) e.AI_PROVIDER = "gateway";
  }
  if (!has("IMAGE_PROVIDER")) {
    if (has("OPENAI_API_KEY")) e.IMAGE_PROVIDER = "openai";
    else if (gatewayOk) e.IMAGE_PROVIDER = "gateway";
  }
  return e as T & EnvMap;
}

function derive(seed: string, label: string, bytes: number) {
  return Buffer.from(hkdfSync("sha256", seed, "viral-os", label, bytes)).toString("base64");
}

/** Supabase's integration URL carries pooler hints (supa=, pgbouncer=) that aren't Postgres settings. */
export function cleanPostgresUrl(url: string) {
  try {
    const u = new URL(url);
    for (const k of ["supa", "pgbouncer", "connection_limit", "pool_timeout"]) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return url;
  }
}

function isTransactionPooler(url: string) {
  try {
    const u = new URL(url);
    return u.port === "6543" || u.searchParams.get("pgbouncer") === "true";
  } catch {
    return false;
  }
}
