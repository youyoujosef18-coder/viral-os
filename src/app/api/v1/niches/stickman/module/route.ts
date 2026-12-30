import { route } from "@/lib/api/handler";
import { STICKMAN_MODULE } from "@/lib/niches/stickman/module.generated";
import { ENGINE_INFO, STICKMAN_STYLES } from "@/lib/niches/stickman/styles";

/** The connected module: repository, the commit its rules were synced from, and its 20 styles. */
export const GET = route(async () => ({
  ...STICKMAN_MODULE,
  engines: ENGINE_INFO,
  styles: STICKMAN_STYLES.map((s) => ({ id: s.id, engine: s.engine, name: s.name, look: s.look, goodFor: s.goodFor, noImageApi: !!s.noImageApi, thumbnail: `/niches/stickman/${s.id.toLowerCase()}.jpg` })),
}));
