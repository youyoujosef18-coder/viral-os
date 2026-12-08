import { env } from "../../env";

export const GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v1";

type RequestContext = { get?: () => { headers?: Record<string, string | string[] | undefined> } | undefined };

/**
 * Credential for Vercel AI Gateway: AI_GATEWAY_API_KEY when set, otherwise the deployment's OIDC token.
 * On Vercel the token arrives with each request (x-vercel-oidc-token) and rotates within the hour, so
 * it is read per call, never cached. This is the same lookup @vercel/oidc performs.
 */
export function gatewayCredential(): string | null {
  const key = env().AI_GATEWAY_API_KEY;
  if (key) return key;
  try {
    const ctx = (globalThis as Record<symbol, RequestContext | undefined>)[Symbol.for("@vercel/request-context")];
    const header = ctx?.get?.()?.headers?.["x-vercel-oidc-token"];
    const token = Array.isArray(header) ? header[0] : header;
    if (token) return token;
  } catch {
    // no request context (e.g. background work)
  }
  return process.env.VERCEL_OIDC_TOKEN || null;
}
