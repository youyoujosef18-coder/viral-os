import { route } from "@/lib/api/handler";
import { listEngines } from "@/lib/clipping/engines";

/** The clipping engines on this deployment, with a live health check each. */
export const GET = route(async () => ({ engines: await listEngines(true) }));
