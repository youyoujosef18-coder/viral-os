/**
 * The interface every clipping engine implements. Clip Studio talks only to this interface, so an engine
 * can be added, swapped or removed without changing the rest of the app. Jobs and clips always land in
 * the same tables (clip_jobs, clips), whatever engine produced them.
 */
export type EngineId = "native" | "youtube" | "openshorts";

export type EngineHealth = { ok: boolean; detail: string; checkedAt: string };

export type EngineInfo = {
  id: EngineId;
  name: string;
  /** builtin: runs inside VIRAL OS | external: a separate service VIRAL OS calls over HTTP */
  kind: "builtin" | "external";
  /** What the engine can do, for the UI and the Clip Producer. */
  capabilities: string[];
  /** Where it gets its source from. */
  sources: ("file" | "youtube")[];
};

export type EngineJobStatus = { id: string; engine: EngineId; status: string; progress: number; stage: string | null; error: string | null };

export interface ClipEngine extends EngineInfo {
  /** Parse and check a job request; throws a 400 with the reason when it's not valid for this engine. */
  validateInput(raw: unknown): unknown;
  /** Whether the engine is set up on this deployment (keys, URLs, binaries), without network calls. */
  initialize(): { ready: boolean; reason?: string };
  createJob(userId: string, raw: unknown): Promise<{ id: string }>;
  getJobStatus(userId: string, jobId: string): Promise<EngineJobStatus>;
  getResults(userId: string, jobId: string): Promise<unknown[]>;
  cancelJob(userId: string, jobId: string): Promise<void>;
  /** Live check (binaries present, service reachable). */
  healthCheck(): Promise<EngineHealth>;
}
