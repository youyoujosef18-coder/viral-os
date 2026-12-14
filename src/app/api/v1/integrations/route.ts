import { route } from "@/lib/api/handler";
import { integrationStatus } from "@/lib/env";
import { PLATFORMS, getAdapter } from "@/lib/providers/platforms";
import { redirectUriFor } from "@/lib/services/oauth";
import { AI_SETUP, getWorkingAIProviders } from "@/lib/providers/ai";
import { browserAIContext } from "@/lib/ai-context";
import { ffmpegAvailable } from "@/lib/services/analyzer";
import { onlineRunner } from "@/lib/services/runner";

/** Which integrations are configured + exact setup steps. Never returns secret values. */
export const GET = route(async ({ user }) => {
  const s = integrationStatus();
  const { working: providers, broken } = await getWorkingAIProviders();
  const onDevice = browserAIContext();
  const computer = await onlineRunner(user.id);
  return {
    // "Configured" means an AI that is actually answering, not just a saved key.
    status: { ...s, ai: providers.length > 0 || !!computer || !!onDevice?.capable },
    aiBroken: broken,
    aiProvider: providers[0]?.name ?? (computer ? "your-computer" : onDevice?.capable ? "on-device" : null),
    aiModel: providers[0]?.model ?? (computer ? (computer.engine ?? computer.name) : onDevice?.capable ? onDevice.model : null),
    computerAI: computer ? { name: computer.name, engine: computer.engine } : null,
    aiProviders: providers.map((p) => p.name),
    onDeviceAI: !!onDevice?.capable,
    ffmpeg: await ffmpegAvailable(),
    platforms: PLATFORMS.map((p) => {
      const a = getAdapter(p);
      return { platform: p, name: a.displayName, configured: a.isConfigured(), redirectUri: redirectUriFor(p), setup: a.setupInstructions };
    }),
    setup: {
      ai: AI_SETUP,
      youtubePublic: "Set YOUTUBE_API_KEY (Google Cloud → Credentials → API key, restricted to YouTube Data API v3). Powers Trend Radar, keyword competition and competitor lookups.",
      queue: "Optional. Without Redis, VIRAL OS publishes, runs automations and syncs analytics by itself while the app is open (and once a day from the cron). Add REDIS_URL plus `npm run worker` on a persistent host for exact timing when nobody has the app open.",
      image: "On Vercel thumbnails use Vercel AI Gateway automatically. Elsewhere set AI_GATEWAY_API_KEY, or IMAGE_PROVIDER=openai with OPENAI_API_KEY.",
      searchVolume: "Search volume is shown only from a licensed provider. None is configured, so volume is reported as unavailable instead of estimated.",
    },
  };
});
