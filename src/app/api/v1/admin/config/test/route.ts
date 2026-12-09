import { ownerRoute } from "@/lib/api/owner";
import { loadConfigOverrides } from "@/lib/services/config";
import { testAIProviders } from "@/lib/providers/ai";

/** Owner only: sends a one-word request to every configured AI provider and reports each result. */
export const POST = ownerRoute(async () => {
  await loadConfigOverrides(true);
  return { results: await testAIProviders() };
});
