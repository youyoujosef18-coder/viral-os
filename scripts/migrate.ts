/**
 * Applies db/bootstrap.sql (idempotent Supabase-compat objects) and then all
 * Drizzle migrations in db/migrations. Usage: npm run db:migrate
 *
 * With --if-configured (used by the Vercel build) it skips, instead of failing,
 * when DATABASE_URL isn't set, so a deploy without a database still builds.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createClient } from "@supabase/supabase-js";
import { resolveEnv } from "../src/lib/env-resolve";
import { BOOTSTRAP_OWNER_SHA256 } from "../src/lib/owners";

async function main() {
  const env = resolveEnv(process.env);
  const url = env.DATABASE_URL;
  if (!url && process.argv.includes("--if-configured")) {
    console.warn("! DATABASE_URL is not set: skipping database migrations. Sign-in will not work until it is set.");
    return;
  }
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = postgres(url, { max: 1, onnotice: () => {}, prepare: env.DATABASE_POOLER !== "true" });
  try {
    const bootstrap = readFileSync(path.join(process.cwd(), "db/bootstrap.sql"), "utf8");
    await client.unsafe(bootstrap);
    console.log("✓ bootstrap applied");
    await migrate(drizzle(client), { migrationsFolder: path.join(process.cwd(), "db/migrations") });
    console.log("✓ migrations applied");
    if (BOOTSTRAP_OWNER_SHA256.length) {
      const promoted = await client`
        update profiles set role = 'owner'
        where role <> 'owner' and encode(sha256(convert_to(lower(email), 'UTF8')), 'hex') = any(${BOOTSTRAP_OWNER_SHA256}::text[])
        returning id`;
      console.log(`✓ owner accounts checked (${promoted.length} promoted)`);
    }
  } finally {
    await client.end();
  }
  await ensureStorageBucket(env);
}

/** Creates the private media bucket when uploads go to Supabase Storage. */
async function ensureStorageBucket(env: Record<string, string | undefined>) {
  if (env.STORAGE_PROVIDER !== "supabase" || !env.NEXT_PUBLIC_SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return;
  const bucket = env.SUPABASE_STORAGE_BUCKET || "media";
  const supabase = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { data } = await supabase.storage.getBucket(bucket);
  if (data) return console.log(`✓ storage bucket "${bucket}" exists`);
  const { error } = await supabase.storage.createBucket(bucket, { public: false });
  if (error && !/already exists/i.test(error.message)) throw new Error(`Could not create storage bucket "${bucket}": ${error.message}`);
  console.log(`✓ storage bucket "${bucket}" created`);
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
