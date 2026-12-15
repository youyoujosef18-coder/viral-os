import { COMPAT_PROVIDERS } from "./ai-catalog";
import { z } from "zod";
import { resolveEnv } from "./env-resolve";
import { getConfigOverrides } from "./config-overrides";
import { browserAIContext } from "./ai-context";

/**
 * Central, validated environment configuration.
 * Server-only values must never be imported into client components.
 * Every integration is optional: a missing credential disables that
 * integration and the UI shows a documented connection flow instead.
 */
const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_URL: z.string().url().default("http://localhost:3000"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  /** Set to "true" when DATABASE_URL points at a transaction pooler (Supabase port 6543). */
  DATABASE_POOLER: optional,
  REDIS_URL: optional,

  AUTH_PROVIDER: z.enum(["supabase", "local"]).default("local"),
  NEXT_PUBLIC_SUPABASE_URL: optional,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: optional,
  SUPABASE_SERVICE_ROLE_KEY: optional,

  /** 32-byte key, base64 encoded. Encrypts OAuth tokens at rest (AES-256-GCM). */
  TOKEN_ENCRYPTION_KEY: optional,
  /** Secret used to sign local session cookies and OAuth state. */
  SESSION_SECRET: optional,

  STORAGE_PROVIDER: z.enum(["local", "supabase"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("./.storage"),
  SUPABASE_STORAGE_BUCKET: z.string().default("media"),

  AI_PROVIDER: z.enum(["anthropic", "openai", "gemini", "groq", "openrouter", "mistral", "deepseek", "xai", "gateway", "mock", "none"]).default("none"),
  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5-5"),
  OPENAI_API_KEY: optional,
  OPENAI_BASE_URL: optional,
  OPENAI_MODEL: z.string().default("gpt-5-mini"),
  // OpenAI-compatible services (see src/lib/ai-catalog.ts). Gemini, Groq, OpenRouter and Mistral have free tiers.
  GEMINI_API_KEY: optional,
  GEMINI_MODEL: z.string().default("gemini-flash-latest"),
  GROQ_API_KEY: optional,
  GROQ_MODEL: z.string().default("openai/gpt-oss-120b"),
  OPENROUTER_API_KEY: optional,
  OPENROUTER_MODEL: z.string().default("openrouter/free"),
  MISTRAL_API_KEY: optional,
  MISTRAL_MODEL: z.string().default("mistral-small-latest"),
  DEEPSEEK_API_KEY: optional,
  DEEPSEEK_MODEL: z.string().default("deepseek-chat"),
  XAI_API_KEY: optional,
  XAI_MODEL: z.string().default("grok-4"),
  /** Vercel AI Gateway: on Vercel it signs in with the deployment's OIDC token; elsewhere set AI_GATEWAY_API_KEY. */
  AI_GATEWAY_API_KEY: optional,
  AI_GATEWAY_MODEL: z.string().default("anthropic/claude-sonnet-5"),
  AI_GATEWAY_IMAGE_MODEL: z.string().default("openai/gpt-image-2"),

  IMAGE_PROVIDER: z.enum(["openai", "gateway", "none"]).default("none"),
  OPENAI_IMAGE_MODEL: z.string().default("gpt-image-1"),

  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  YOUTUBE_API_KEY: optional,
  /** "true" asks for the youtube.force-ssl scope so Clip Studio can read caption tracks of the user's own videos. */
  YOUTUBE_CAPTION_ACCESS: optional,
  /** Testing only: point the YouTube Data / Analytics API calls at a mock server. Leave unset in production. */
  YOUTUBE_API_BASE_URL: optional,
  YOUTUBE_ANALYTICS_BASE_URL: optional,

  TIKTOK_CLIENT_KEY: optional,
  TIKTOK_CLIENT_SECRET: optional,
  /** Upload-Post (upload-post.com): posts to TikTok through its TikTok-approved app, so public posts work before our own app is audited. */
  UPLOAD_POST_API_KEY: optional,
  /** Lime Social (limesocial.io): free plan with API posting; publishes to TikTok publicly through its TikTok app. */
  LIME_SOCIAL_API_KEY: optional,
  /** Zernio (zernio.com): first 2 accounts free with unlimited posts; publishes to TikTok publicly through its TikTok app. */
  ZERNIO_API_KEY: optional,
  /** OpenShorts (github.com/mutonby/openshorts) instance for the external clipping engine, e.g. https://clips.example.com. */
  OPENSHORTS_URL: optional,
  /** Bearer key for a hosted OpenShorts account (osk_...); self-hosted instances need none. */
  OPENSHORTS_API_KEY: optional,

  /** Microsoft Azure Speech (official; free F0 tier) for the CEO's Ultron voice: key and region, e.g. westeurope. */
  AZURE_SPEECH_KEY: optional,
  AZURE_SPEECH_REGION: optional,
  /** Azure neural voice for the CEO's English replies; OpenUltron's Ultron uses en-US-ChristopherNeural. */
  ULTRON_VOICE: optional,

  INSTAGRAM_APP_ID: optional,
  INSTAGRAM_APP_SECRET: optional,
  INSTAGRAM_GRAPH_VERSION: z.string().default("v25.0"),

  CRON_SECRET: optional,
  /** Header your host sets with the real client IP and clients cannot forge (e.g. "x-real-ip" behind nginx). Default: last X-Forwarded-For hop. */
  TRUSTED_IP_HEADER: optional,
  /** Comma-separated emails that become workspace owners when they sign up or sign in. */
  OWNER_EMAIL: optional,
});

export type Env = z.infer<typeof schema>;

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  // Settings saved by the owner in the app take precedence over the server environment.
  const overrides = getConfigOverrides();
  if (Object.keys(overrides).length) {
    const withOverrides = parseEnv(overrides);
    if (withOverrides.success) return (cached = withOverrides.data);
    console.error("Ignoring in-app settings that don't validate:", describeIssues(withOverrides.error));
  }
  const parsed = parseEnv({});
  if (!parsed.success) throw new Error(`Invalid environment configuration: ${describeIssues(parsed.error)}`);
  cached = parsed.data;
  return cached;
}

function parseEnv(extra: Record<string, string>) {
  return schema.safeParse(resolveEnv({ ...process.env, ...extra }));
}

function describeIssues(error: z.ZodError) {
  return error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

/** Checks a candidate set of in-app settings before saving; returns the problems, or null when valid. */
export function validateOverrides(candidate: Record<string, string>): string | null {
  const r = parseEnv(candidate);
  return r.success ? null : describeIssues(r.error);
}

/** For tests: drop the cached env so changes to process.env take effect. */
export function resetEnvCache() {
  cached = null;
}

export type IntegrationKey =
  | "ai"
  | "image"
  | "youtube_oauth"
  | "youtube_public"
  | "tiktok"
  | "instagram"
  | "queue"
  | "supabase_auth"
  | "supabase_storage"
  | "token_encryption";

/** AI Gateway works with an API key anywhere, or with the deployment's own OIDC token on Vercel. */
export function gatewayReachable(e: Env) {
  return !!e.AI_GATEWAY_API_KEY || !!process.env.VERCEL;
}

/** Report which integrations are configured. Never exposes secret values. */
export function integrationStatus(): Record<IntegrationKey, boolean> {
  const e = env();
  return {
    ai:
      (e.AI_PROVIDER === "anthropic" && !!e.ANTHROPIC_API_KEY) ||
      (e.AI_PROVIDER === "openai" && !!e.OPENAI_API_KEY) ||
      (e.AI_PROVIDER === "gateway" && gatewayReachable(e)) ||
      (e.AI_PROVIDER === "mock" && e.NODE_ENV === "test") ||
      (e.AI_PROVIDER !== "none" && e.AI_PROVIDER !== "mock" && (!!e.ANTHROPIC_API_KEY || !!e.OPENAI_API_KEY || COMPAT_PROVIDERS.some((p) => !!e[p.keyVar]))) ||
      !!browserAIContext()?.capable ||
      !!browserAIContext()?.remote,
    image: (e.IMAGE_PROVIDER === "openai" && !!e.OPENAI_API_KEY) || (e.IMAGE_PROVIDER === "gateway" && gatewayReachable(e)),
    youtube_oauth: !!e.GOOGLE_CLIENT_ID && !!e.GOOGLE_CLIENT_SECRET,
    youtube_public: !!e.YOUTUBE_API_KEY,
    tiktok: !!e.TIKTOK_CLIENT_KEY && !!e.TIKTOK_CLIENT_SECRET,
    instagram: !!e.INSTAGRAM_APP_ID && !!e.INSTAGRAM_APP_SECRET,
    queue: !!e.REDIS_URL,
    supabase_auth: !!e.NEXT_PUBLIC_SUPABASE_URL && !!e.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    supabase_storage: !!e.NEXT_PUBLIC_SUPABASE_URL && !!e.SUPABASE_SERVICE_ROLE_KEY,
    token_encryption: !!e.TOKEN_ENCRYPTION_KEY,
  };
}
