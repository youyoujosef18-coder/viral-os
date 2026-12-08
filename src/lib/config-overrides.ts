/**
 * In-memory copy of the settings the owner saved in the app (Owner console → Keys & integrations).
 * Kept dependency-free so env.ts can read it without import cycles; services/config.ts fills it.
 */
let overrides: Record<string, string> = {};

export function getConfigOverrides(): Record<string, string> {
  return overrides;
}

export function setConfigOverrides(next: Record<string, string>) {
  overrides = next;
}
