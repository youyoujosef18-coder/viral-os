import { eq } from "drizzle-orm";
import { schema, serviceDb } from "../db/client";
import { env, resetEnvCache, validateOverrides } from "../env";
import { getConfigOverrides, setConfigOverrides } from "../config-overrides";
import { decryptSecret, encryptSecret } from "../crypto";
import { ApiError } from "../api/errors";
import { closeRedis } from "../queue/redis";
import { logger } from "../logger";
import { resolveEnv } from "../env-resolve";
import { AI_PROVIDER_IDS, COMPAT_PROVIDERS } from "../ai-catalog";
import { clearAIHealth } from "../providers/ai/health";

/**
 * Keys & integrations the owner can set from the app instead of the hosting dashboard.
 * Secrets are stored AES-256-GCM encrypted (TOKEN_ENCRYPTION_KEY) in app_settings and are never sent
 * back to the browser; only whether they're set and their last four characters.
 * Database, session and encryption settings are deliberately not editable here: changing them from
 * inside the app could lock everyone out.
 */
export type ConfigField = {
  key: string;
  label: string;
  group: string;
  secret: boolean;
  options?: string[];
  help: string;
};

export const CONFIG_FIELDS: ConfigField[] = [
  { key: "AI_PROVIDER", label: "AI provider", group: "AI", secret: false, options: [...AI_PROVIDER_IDS, "none"], help: "Which AI answers first. Leave empty to choose automatically: a pasted key picks its provider. Every other service with a key is tried next if it fails, then on-device AI." },
  { key: "AI_GATEWAY_API_KEY", label: "Vercel AI Gateway key", group: "AI", secret: true, help: "Not needed on Vercel. Needed for the worker or other hosts." },
  { key: "AI_GATEWAY_MODEL", label: "AI Gateway text model", group: "AI", secret: false, help: "Default anthropic/claude-sonnet-5." },
  { key: "ANTHROPIC_API_KEY", label: "Anthropic API key", group: "AI", secret: true, help: "From console.anthropic.com → API keys." },
  { key: "ANTHROPIC_MODEL", label: "Anthropic model", group: "AI", secret: false, help: "Default claude-sonnet-5-5." },
  { key: "OPENAI_API_KEY", label: "OpenAI API key", group: "AI", secret: true, help: "From platform.openai.com → API keys." },
  { key: "OPENAI_MODEL", label: "OpenAI model", group: "AI", secret: false, help: "Default gpt-5-mini." },
  ...COMPAT_PROVIDERS.flatMap((p): ConfigField[] => [
    { key: p.keyVar, label: `${p.label} API key${p.free ? " (free tier)" : ""}`, group: "AI", secret: true, help: p.keyHelp },
    { key: p.modelVar, label: `${p.label} model`, group: "AI", secret: false, help: `Default ${p.defaultModel}.` },
  ]),
  { key: "IMAGE_PROVIDER", label: "Thumbnail image provider", group: "Thumbnails", secret: false, options: ["gateway", "openai", "none"], help: "Leave empty to choose automatically." },
  { key: "AI_GATEWAY_IMAGE_MODEL", label: "AI Gateway image model", group: "Thumbnails", secret: false, help: "Default openai/gpt-image-2." },
  { key: "OPENAI_IMAGE_MODEL", label: "OpenAI image model", group: "Thumbnails", secret: false, help: "Default gpt-image-1." },
  { key: "YOUTUBE_API_KEY", label: "YouTube Data API key", group: "YouTube", secret: true, help: "Google Cloud → APIs & Services → Credentials → API key, restricted to YouTube Data API v3." },
  { key: "GOOGLE_CLIENT_ID", label: "Google OAuth client ID", group: "YouTube", secret: false, help: "For connecting YouTube channels. Google Cloud → Credentials → OAuth client (Web)." },
  { key: "GOOGLE_CLIENT_SECRET", label: "Google OAuth client secret", group: "YouTube", secret: true, help: "From the same OAuth client." },
  { key: "TIKTOK_CLIENT_KEY", label: "TikTok client key", group: "TikTok", secret: false, help: "developers.tiktok.com → your app." },
  { key: "TIKTOK_CLIENT_SECRET", label: "TikTok client secret", group: "TikTok", secret: true, help: "From the same TikTok app." },
  { key: "UPLOAD_POST_API_KEY", label: "Upload-Post API key", group: "TikTok", secret: true, help: "Optional. Publishes TikTok posts publicly on schedule through Upload-Post's TikTok-approved app (paid plan needed for TikTok). upload-post.com → API Keys. Then choose it per account in Settings → Connections → Account settings." },
  { key: "LIME_SOCIAL_API_KEY", label: "Lime Social API key", group: "TikTok", secret: true, help: "Optional and free. Publishes TikTok posts publicly on schedule through Lime Social's TikTok app (Free plan: API posting, up to 5 accounts). limesocial.io → API keys. Then choose it per account in Settings → Connections → Account settings." },
  { key: "ZERNIO_API_KEY", label: "Zernio API key", group: "TikTok", secret: true, help: "Optional and free for 2 accounts (unlimited posts). Publishes TikTok posts publicly on schedule through Zernio's TikTok app. zernio.com → API keys. Then choose it per account in Settings → Connections → Account settings." },
  { key: "OPENSHORTS_URL", label: "OpenShorts engine URL", group: "Clip Studio", secret: false, help: "Optional external clipping engine with face-tracked reframing (github.com/mutonby/openshorts). The address of your OpenShorts backend, reachable from the internet, e.g. https://openshorts.example.com. Leave empty to use the built-in engine only." },
  { key: "OPENSHORTS_API_KEY", label: "OpenShorts API key", group: "Clip Studio", secret: true, help: "Only for a hosted OpenShorts account (osk_...). Self-hosted instances need none." },
  { key: "AZURE_SPEECH_KEY", label: "Azure Speech key", group: "CEO voice", secret: true, help: "Gives the CEO OpenUltron's Ultron voice (Microsoft's Christopher neural voice, deepened, with a metallic effect). Free tier: portal.azure.com → Create a resource → Speech → pricing tier Free F0 → Keys and Endpoint → Key 1. Without it the same voice comes from Microsoft Edge's free read-aloud service (no key, but unofficial and less dependable)." },
  { key: "AZURE_SPEECH_REGION", label: "Azure Speech region", group: "CEO voice", secret: false, help: "The Location/Region shown next to the key, e.g. westeurope or francecentral." },
  { key: "ULTRON_VOICE", label: "Ultron voice name", group: "CEO voice", secret: false, help: "Optional. The Azure neural voice for English replies (default en-US-ChristopherNeural, as in OpenUltron). French replies use fr-FR-HenriNeural and Arabic ones ar-DZ-IsmaelNeural." },
  { key: "INSTAGRAM_APP_ID", label: "Instagram app ID", group: "Instagram", secret: false, help: "developers.facebook.com → your app." },
  { key: "INSTAGRAM_APP_SECRET", label: "Instagram app secret", group: "Instagram", secret: true, help: "From the same Meta app." },
  { key: "REDIS_URL", label: "Redis URL", group: "Background queue", secret: true, help: "e.g. from Upstash (rediss://…). Also set it on the worker host." },
];

const FIELD = new Map(CONFIG_FIELDS.map((f) => [f.key, f]));
const SETTINGS_KEY = "integration_config";
const REFRESH_MS = 30_000;

type Stored = Record<string, { enc?: string; value?: string }>;

let loadedAt = 0;
let inflight: Promise<void> | null = null;

/** Reads the owner's saved settings into memory. Cheap to call often: it refreshes at most every 30 s. */
export async function loadConfigOverrides(force = false): Promise<void> {
  if (!force && Date.now() - loadedAt < REFRESH_MS) return;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) return;
      const [row] = await serviceDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, SETTINGS_KEY));
      apply(decode((row?.value ?? {}) as Stored));
      loadedAt = Date.now();
    } catch (err) {
      logger.error("Could not load in-app settings", { err: (err as Error).message });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function decode(stored: Stored): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(stored)) {
    if (!FIELD.has(key)) continue;
    try {
      const value = v.enc ? decryptSecret(v.enc) : v.value;
      if (value) out[key] = value;
    } catch {
      logger.error("Could not decrypt an in-app setting; skipping it", { key });
    }
  }
  return out;
}

function apply(next: Record<string, string>) {
  const prev = getConfigOverrides();
  if (JSON.stringify(prev) === JSON.stringify(next)) return;
  setConfigOverrides(next);
  resetEnvCache();
  // A new Redis URL needs a new connection.
  if (prev.REDIS_URL !== next.REDIS_URL) void closeRedis();
}

/** What the owner console shows. Secret values never leave the server. */
export async function getConfigView() {
  await loadConfigOverrides(true);
  const saved = getConfigOverrides();
  const effective = resolveEnv({ ...process.env, ...saved });
  const defaults = env();
  return CONFIG_FIELDS.map((f) => {
    const fromApp = saved[f.key];
    const fromEnv = process.env[f.key];
    const auto = !fromApp && !fromEnv ? effective[f.key] : undefined;
    const builtIn = !fromApp && !fromEnv && !auto && !f.secret ? (defaults as Record<string, unknown>)[f.key] : undefined;
    const fallback = typeof builtIn === "string" && builtIn !== "none" ? builtIn : undefined;
    const value = fromApp ?? fromEnv ?? auto ?? fallback ?? null;
    return {
      ...f,
      source: fromApp ? "app" : fromEnv ? "server" : auto ? "automatic" : fallback ? "default" : null,
      set: !!value,
      value: f.secret ? null : value,
      hint: f.secret && value ? `ends ${value.slice(-4)}` : null,
    };
  });
}

/** Saves changes: a string sets a value, null removes the in-app value (the server's own value applies again). */
export async function saveConfig(actorId: string, changes: Record<string, string | null>) {
  if (!env().TOKEN_ENCRYPTION_KEY) throw new ApiError(503, "TOKEN_ENCRYPTION_KEY is needed to store keys securely.", "not_configured");
  for (const key of Object.keys(changes)) if (!FIELD.has(key)) throw new ApiError(400, `${key} can't be set from the app.`, "invalid_value");

  const [row] = await serviceDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, SETTINGS_KEY));
  const stored: Stored = { ...((row?.value ?? {}) as Stored) };
  const plain = decode(stored);
  for (const [key, raw] of Object.entries(changes)) {
    const value = raw?.trim() ?? "";
    if (!value) {
      delete stored[key];
      delete plain[key];
      continue;
    }
    const field = FIELD.get(key)!;
    if (field.options && !field.options.includes(value)) throw new ApiError(400, `${field.label} must be one of: ${field.options.join(", ")}.`, "invalid_value");
    if (value.length > 4000) throw new ApiError(400, `${field.label} is too long.`, "invalid_value");
    stored[key] = field.secret ? { enc: encryptSecret(value) } : { value };
    plain[key] = value;
  }
  const problem = validateOverrides(plain);
  if (problem) throw new ApiError(400, `Not saved: ${problem}`, "invalid_value");

  await serviceDb()
    .insert(schema.appSettings)
    .values({ key: SETTINGS_KEY, value: stored, updatedBy: actorId })
    .onConflictDoUpdate({ target: schema.appSettings.key, set: { value: stored, updatedBy: actorId, updatedAt: new Date() } });
  const { audit } = await import("./admin");
  await audit(actorId, "config_changed", null, { keys: Object.keys(changes), cleared: Object.entries(changes).filter(([, v]) => !v?.trim()).map(([k]) => k) });
  await loadConfigOverrides(true);
  // A new key or model for a provider deserves a fresh chance, even if the old one was failing.
  const touched = Object.keys(changes).flatMap((k) => {
    if (k.startsWith("ANTHROPIC_")) return ["anthropic"];
    if (k.startsWith("OPENAI_") && !k.includes("IMAGE")) return ["openai"];
    if (k.startsWith("AI_GATEWAY_") && !k.includes("IMAGE")) return ["gateway"];
    const p = COMPAT_PROVIDERS.find((c) => c.keyVar === k || c.modelVar === k);
    return p ? [p.id] : [];
  });
  await clearAIHealth([...new Set(touched)]);
  return getConfigView();
}
