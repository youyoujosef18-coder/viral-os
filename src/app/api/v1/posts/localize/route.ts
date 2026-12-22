import { route } from "@/lib/api/handler";
import { localizeForMarket } from "@/lib/services/market-posting";

/** Rewrite a caption for a market (USA / France): its language, 3–5 hashtags used there. */
export const POST = route(async ({ req }) => localizeForMarket(await req.json().catch(() => ({}))), {
  rateLimit: { bucket: "localize", limit: 120, windowSeconds: 3600 },
});
