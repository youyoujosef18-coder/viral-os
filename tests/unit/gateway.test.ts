import { afterEach, describe, expect, it } from "vitest";
import { gatewayCredential } from "@/lib/providers/ai/gateway";
import { resetEnvCache } from "@/lib/env";

const CTX = Symbol.for("@vercel/request-context");
const g = globalThis as unknown as Record<symbol, unknown>;

afterEach(() => {
  delete g[CTX];
  delete process.env.AI_GATEWAY_API_KEY;
  delete process.env.VERCEL_OIDC_TOKEN;
  resetEnvCache();
});

describe("AI Gateway credential", () => {
  it("reads the per-request OIDC token Vercel passes in", () => {
    g[CTX] = { get: () => ({ headers: { "x-vercel-oidc-token": "oidc-from-request" } }) };
    expect(gatewayCredential()).toBe("oidc-from-request");
  });
  it("prefers an explicit AI_GATEWAY_API_KEY", () => {
    process.env.AI_GATEWAY_API_KEY = "explicit-key";
    resetEnvCache();
    g[CTX] = { get: () => ({ headers: { "x-vercel-oidc-token": "oidc-from-request" } }) };
    expect(gatewayCredential()).toBe("explicit-key");
  });
  it("falls back to VERCEL_OIDC_TOKEN, else nothing", () => {
    expect(gatewayCredential()).toBeNull();
    process.env.VERCEL_OIDC_TOKEN = "env-token";
    expect(gatewayCredential()).toBe("env-token");
  });
});
