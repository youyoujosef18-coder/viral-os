import { describe, expect, it } from "vitest";
import { cleanPostgresUrl, resolveEnv } from "@/lib/env-resolve";

const supabaseVercel = {
  VERCEL: "1",
  VERCEL_PROJECT_PRODUCTION_URL: "viral-os-iota.vercel.app",
  POSTGRES_URL: "postgres://postgres.abc:pw@aws-0-eu-central-1.pooler.supabase.com:6543/postgres?sslmode=require&supa=base-pooler.x",
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-key",
  SUPABASE_JWT_SECRET: "jwt-secret-from-supabase",
};

describe("resolveEnv (Vercel + Supabase Marketplace integration)", () => {
  it("fills the database, pooler, app URL, storage and secrets from the integration", () => {
    const e = resolveEnv(supabaseVercel);
    expect(e.DATABASE_URL).toBe("postgres://postgres.abc:pw@aws-0-eu-central-1.pooler.supabase.com:6543/postgres?sslmode=require");
    expect(e.DATABASE_POOLER).toBe("true");
    expect(e.APP_URL).toBe("https://viral-os-iota.vercel.app");
    expect(e.STORAGE_PROVIDER).toBe("supabase");
    expect(e.NEXT_PUBLIC_SUPABASE_URL).toBe("https://abc.supabase.co");
    expect(Buffer.from(e.TOKEN_ENCRYPTION_KEY!, "base64")).toHaveLength(32);
    expect(e.SESSION_SECRET!.length).toBeGreaterThanOrEqual(48);
    expect(e.SESSION_SECRET).not.toBe(e.TOKEN_ENCRYPTION_KEY);
  });

  it("derives the same secrets every time (sessions survive redeploys)", () => {
    expect(resolveEnv(supabaseVercel).SESSION_SECRET).toBe(resolveEnv(supabaseVercel).SESSION_SECRET);
    expect(resolveEnv(supabaseVercel).TOKEN_ENCRYPTION_KEY).toBe(resolveEnv(supabaseVercel).TOKEN_ENCRYPTION_KEY);
  });

  it("never overrides values that are set explicitly", () => {
    const e = resolveEnv({ ...supabaseVercel, DATABASE_URL: "postgres://own:5432/db", APP_URL: "https://mine.example", SESSION_SECRET: "s", TOKEN_ENCRYPTION_KEY: "k", STORAGE_PROVIDER: "local", DATABASE_POOLER: "false" });
    expect(e).toMatchObject({ DATABASE_URL: "postgres://own:5432/db", APP_URL: "https://mine.example", SESSION_SECRET: "s", TOKEN_ENCRYPTION_KEY: "k", STORAGE_PROVIDER: "local", DATABASE_POOLER: "false" });
  });

  it("leaves a plain local setup untouched", () => {
    const local = { DATABASE_URL: "postgres://localhost:5432/viral_os" };
    expect(resolveEnv(local)).toEqual(local);
  });

  it("cleans pooler hints but keeps sslmode", () => {
    expect(cleanPostgresUrl("postgres://u:p@h:6543/d?sslmode=require&pgbouncer=true&supa=x")).toBe("postgres://u:p@h:6543/d?sslmode=require");
  });
});

describe("resolveEnv picks Vercel AI Gateway", () => {
  it("on Vercel with no AI keys, text and images use the gateway", () => {
    const e = resolveEnv({ VERCEL: "1" });
    expect(e.AI_PROVIDER).toBe("gateway");
    expect(e.IMAGE_PROVIDER).toBe("gateway");
  });
  it("an explicit provider wins; a pasted Anthropic/OpenAI key picks its own provider", () => {
    expect(resolveEnv({ VERCEL: "1", AI_PROVIDER: "openai", ANTHROPIC_API_KEY: "k" }).AI_PROVIDER).toBe("openai");
    expect(resolveEnv({ VERCEL: "1", ANTHROPIC_API_KEY: "k" }).AI_PROVIDER).toBe("anthropic");
    expect(resolveEnv({ VERCEL: "1", ANTHROPIC_API_KEY: "k" }).IMAGE_PROVIDER).toBe("gateway");
    expect(resolveEnv({ VERCEL: "1", OPENAI_API_KEY: "k" })).toMatchObject({ AI_PROVIDER: "openai", IMAGE_PROVIDER: "openai" });
  });
  it("off Vercel, only an AI_GATEWAY_API_KEY turns it on", () => {
    expect(resolveEnv({}).AI_PROVIDER).toBeUndefined();
    expect(resolveEnv({ AI_GATEWAY_API_KEY: "k" }).AI_PROVIDER).toBe("gateway");
  });
});

describe("resolveEnv picks up Upstash Redis from the Vercel Marketplace", () => {
  it("uses KV_URL when REDIS_URL isn't set", () => {
    expect(resolveEnv({ KV_URL: "rediss://default:pw@eu1-x.upstash.io:6379" }).REDIS_URL).toBe("rediss://default:pw@eu1-x.upstash.io:6379");
  });
  it("an explicit REDIS_URL wins, and a non-Redis KV_URL is ignored", () => {
    expect(resolveEnv({ KV_URL: "rediss://a", REDIS_URL: "redis://b" }).REDIS_URL).toBe("redis://b");
    expect(resolveEnv({ KV_URL: "https://eu1-x.upstash.io" }).REDIS_URL).toBeUndefined();
  });
});
