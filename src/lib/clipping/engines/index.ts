import { nativeEngine } from "./native";
import { youtubeEngine } from "./youtube";
import { openShortsEngine } from "./openshorts";
import { badRequest } from "../../api/errors";
import type { ClipEngine, EngineHealth, EngineId } from "./types";

/** Every clipping engine Clip Studio knows. Add an engine here and it appears in the API and the UI. */
export const ENGINES: Record<EngineId, ClipEngine> = { native: nativeEngine, youtube: youtubeEngine, openshorts: openShortsEngine };

export function getEngine(id: string): ClipEngine {
  const e = ENGINES[id as EngineId];
  if (!e) throw badRequest(`Unknown clipping engine "${id}".`);
  return e;
}

/** Which engine a job request is for: an explicit `engine`, a YouTube link, or the built-in engine. */
export function engineFor(raw: unknown): ClipEngine {
  const r = (raw ?? {}) as { engine?: string; source?: string };
  if (r.engine) return getEngine(r.engine);
  return r.source === "youtube" ? youtubeEngine : nativeEngine;
}

/** Engines with their setup state and (with `live`) a live health check each. */
export async function listEngines(live = true) {
  return Promise.all(
    Object.values(ENGINES).map(async (e) => {
      const init = e.initialize();
      const health: EngineHealth | null = live && init.ready ? await e.healthCheck() : null;
      return { id: e.id, name: e.name, kind: e.kind, sources: e.sources, capabilities: e.capabilities, ready: init.ready && (health ? health.ok : true), note: init.reason ?? null, health };
    }),
  );
}

export type { ClipEngine, EngineId };
